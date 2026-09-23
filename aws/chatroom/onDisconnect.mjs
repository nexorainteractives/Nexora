import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, DeleteCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from "@aws-sdk/client-apigatewaymanagementapi";

const dynamoClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(dynamoClient);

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

export const handler = async (event) => {
    const connectionId = event.requestContext.connectionId;
    const domain = event.requestContext.domainName;
    const stage = event.requestContext.stage;
    const apigw = new ApiGatewayManagementApiClient({ endpoint: `https://${domain}/${stage}` });

    // Get connection info before deleting
    const result = await ddb.send(new GetCommand({
        TableName: 'ChatConnections',
        Key: { connectionId }
    }));
    const connection = result.Item;

    // Delete connection
    await ddb.send(new DeleteCommand({
        TableName: 'ChatConnections',
        Key: { connectionId }
    }));

    // If user was in a room, notify others
    if (connection && connection.roomCode && connection.username) {
        const roomUsers = await getConnectionsByRoom(connection.roomCode);

        const leaveMessage = {
            username: connection.username,
            message: '::LEAVE::',
            timestamp: Date.now()
        };

        const postCalls = roomUsers
            .filter(item => item.connectionId !== connectionId)
            .map(async (item) => {
                try {
                    await apigw.send(new PostToConnectionCommand({
                        ConnectionId: item.connectionId,
                        Data: JSON.stringify(leaveMessage)
                    }));
                } catch (e) {
                    // SDK v3: 410 Gone check
                    if (e.$metadata?.httpStatusCode === 410 || e.name === 'GoneException') {
                        await ddb.send(new DeleteCommand({
                            TableName: 'ChatConnections',
                            Key: { connectionId: item.connectionId }
                        })).catch(() => {});
                    }
                }
            });

        await Promise.all(postCalls);
    }

    return { statusCode: 200, body: 'Disconnected' };
};
