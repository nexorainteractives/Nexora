import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, UpdateCommand, DeleteCommand, PutCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from "@aws-sdk/client-apigatewaymanagementapi";

const dynamoClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(dynamoClient);

const USERS_TABLE = process.env.USERS_TABLE || 'NexoraUsers';
const FREE_ROOM_LIMIT = 10;

const SYSTEM_PREFIXES = [
    '::JOIN_REQUEST::','::APPROVED::','::DENIED::',
    '::PRESENCE::','::LEAVE::','::KICK::','::OWNER_CHANGE::'
];
const TTL_DAYS = 31;

// Flagged words cache - refreshes every 60 seconds
let _fwCache = null;
let _fwCacheTs = 0;
async function getFlaggedWords() {
    const now = Date.now();
    if (_fwCache !== null && (now - _fwCacheTs) < 60000) {
        return _fwCache;
    }
    try {
        const data = await ddb.send(new ScanCommand({ TableName: 'nexora-flagged-words' }));
        _fwCache = (data.Items || []).map(i => String(i.word || '').toLowerCase()).filter(Boolean);
        _fwCacheTs = now;
        console.log('Flagged words refreshed:', _fwCache.length, _fwCache);
    } catch (e) {
        console.error('Failed to load flagged words:', e);
        if (_fwCache === null) _fwCache = [];
    }
    return _fwCache;
}

// Query connections by roomCode using GSI (falls back to Scan if GSI not ready)
async function getConnectionsByRoom(roomCode) {
    try {
        const data = await ddb.send(new QueryCommand({
            TableName: 'ChatConnections',
            IndexName: 'roomCode-index',
            KeyConditionExpression: 'roomCode = :rc',
            ExpressionAttributeValues: { ':rc': roomCode }
        }));
        return data.Items || [];
    } catch (e) {
        // Fallback to Scan if GSI doesn't exist yet
        if (e.name === 'ValidationException' || e.name === 'ResourceNotFoundException') {
            const data = await ddb.send(new ScanCommand({
                TableName: 'ChatConnections',
                FilterExpression: 'roomCode = :rc',
                ExpressionAttributeValues: { ':rc': roomCode }
            }));
            return data.Items || [];
        }
        throw e;
    }
}

// Post to a connection; deletes stale (410 Gone) connections automatically
async function postToConnection(apiGateway, connectionId, data) {
    try {
        await apiGateway.send(new PostToConnectionCommand({
            ConnectionId: connectionId,
            Data: JSON.stringify(data)
        }));
        return true;
    } catch (err) {
        // SDK v3: 410 Gone is on err.$metadata.httpStatusCode
        if (err.$metadata?.httpStatusCode === 410 || err.name === 'GoneException') {
            await ddb.send(new DeleteCommand({
                TableName: 'ChatConnections',
                Key: { connectionId }
            })).catch(() => {});
        }
        return false;
    }
}

export const handler = async (event) => {
    const connectionId = event.requestContext.connectionId;
    const body = JSON.parse(event.body);
    const { action, roomCode, username, message, status, token, isCreating } = body;

    const domain = event.requestContext.domainName;
    const stage = event.requestContext.stage;
    const callbackUrl = `https://${domain}/${stage}`;
    const apiGateway = new ApiGatewayManagementApiClient({ endpoint: callbackUrl });

    console.log('Message received:', { action, roomCode, username, message, status });

    try {
        //  joinRoom 
        if (action === 'joinRoom') {
            console.log('Processing joinRoom:', { username, roomCode, status });
            const roomConnections = await getConnectionsByRoom(roomCode);
            const existingUsers = roomConnections.filter(
                item => item.username === username && item.status === 'ACTIVE' && item.connectionId !== connectionId
            );
            if (existingUsers.length > 0) {
                await postToConnection(apiGateway, connectionId, {
                    type: 'error',
                    error: 'USERNAME_CONFLICT',
                    message: `Username "${username}" is already taken in this room.`,
                    username,
                    roomCode
                });
                return { statusCode: 200, body: JSON.stringify({ error: 'Username conflict' }) };
            }

            // Private Circles are capped at 10 members. The public lobby
            // (000000) and a freshly created room are never rejected.
            if (isCreating || roomCode === '000000') {
                // Fresh room or public lobby: no cap.
            } else {
                const otherActive = roomConnections.filter(item =>
                    item.status === 'ACTIVE' && item.connectionId !== connectionId
                );
                if (otherActive.length >= FREE_ROOM_LIMIT) {
                    await postToConnection(apiGateway, connectionId, {
                        type: 'error',
                        error: 'ROOM_FULL',
                        limit: FREE_ROOM_LIMIT,
                        message: `This Circle is full (maximum ${FREE_ROOM_LIMIT} members).`,
                        username,
                        roomCode,
                    });
                    return { statusCode: 200, body: JSON.stringify({ error: 'Room full' }) };
                }
            }

            await ddb.send(new UpdateCommand({
                TableName: 'ChatConnections',
                Key: { connectionId },
                UpdateExpression: 'SET roomCode = :rc, username = :un, #s = :st, joinedAt = :ja, isHost = :ih',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                    ':rc': roomCode,
                    ':un': username,
                    ':st': status || 'ACTIVE',
                    ':ja': Date.now(),
                    ':ih': !!isCreating,
                }
            }));
            console.log('User joined:', username, roomCode, 'isHost=', !!isCreating);

            // Broadcast current roomState so every client can render the
            // "N/10" counter. Public room (000000) is excluded — no cap.
            if (roomCode !== '000000') {
                const afterConnections = await getConnectionsByRoom(roomCode);
                const active = afterConnections.filter(item => item.status === 'ACTIVE');
                const state = {
                    type: 'roomState',
                    roomCode,
                    memberCount: active.length,
                    limit: FREE_ROOM_LIMIT,
                };
                await Promise.all(active.map(c =>
                    postToConnection(apiGateway, c.connectionId, state)
                ));
            }

            return { statusCode: 200, body: JSON.stringify({ success: true }) };
        }

        //  updateStatus 
        if (action === 'updateStatus') {
            await ddb.send(new UpdateCommand({
                TableName: 'ChatConnections',
                Key: { connectionId },
                UpdateExpression: 'SET #s = :st, updatedAt = :ua',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: { ':st': status, ':ua': Date.now() }
            }));
            return { statusCode: 200, body: JSON.stringify({ success: true }) };
        }

        //  sendMessage 
        if (action === 'sendMessage') {
            const connections = await getConnectionsByRoom(roomCode);

            await Promise.all(connections.map(({ connectionId: tid }) =>
                postToConnection(apiGateway, tid, { username, message, timestamp: Date.now() })
            ));

            // Check flagged words and persist messages
            // - Private rooms: persist all messages (31-day TTL)
            // - Room 000000: persist ONLY flagged messages (so moderation works everywhere)
            const isSystem = SYSTEM_PREFIXES.some(p => message && message.startsWith(p));
            if (message && username && !isSystem) {
                const now = Date.now();
                const truncMsg = message.substring(0, 2000);

                const flaggedWords = await getFlaggedWords();
                console.log('Checking', flaggedWords.length, 'flagged words for room', roomCode, ':', truncMsg.substring(0, 50));
                const lower = truncMsg.toLowerCase();
                const matched = flaggedWords.length > 0 ? flaggedWords.filter(w => lower.includes(w)) : [];

                // Store if: private room, OR message is flagged (flagged msgs from public room are kept for moderation)
                const shouldStore = roomCode !== '000000' || matched.length > 0;
                if (shouldStore) {
                    const item = {
                        roomCode,
                        timestamp: now,
                        username,
                        message: truncMsg,
                        expiresAt: Math.floor(now / 1000) + TTL_DAYS * 24 * 60 * 60
                    };
                    if (matched.length > 0) {
                        item.flagged = true;
                        item.flaggedWords = matched;
                        console.log('Message flagged:', matched);
                    }
                    try {
                        await ddb.send(new PutCommand({ TableName: 'ChatMessages', Item: item }));
                        console.log('Message stored for room', roomCode, 'flagged:', !!item.flagged);
                    } catch (err) {
                        console.error('Failed to store message:', err);
                    }
                }
            }

            return { statusCode: 200, body: JSON.stringify({ success: true }) };
        }

        return { statusCode: 200, body: JSON.stringify({ error: 'Unknown action: ' + action }) };

    } catch (error) {
        console.error('Handler error:', error);
        await postToConnection(apiGateway, connectionId, {
            type: 'error', error: 'SERVER_ERROR', message: 'An error occurred.'
        });
        return { statusCode: 200, body: JSON.stringify({ error: 'Internal error' }) };
    }
};
