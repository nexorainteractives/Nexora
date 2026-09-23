import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const dynamoClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(dynamoClient);

export const handler = async (event) => {
    const connectionId = event.requestContext.connectionId;
    
    console.log('New connection:', connectionId);
    
    try {
        // Store the connection
        await ddb.send(new PutCommand({
            TableName: 'ChatConnections',
            Item: {
                connectionId: connectionId,
                connectedAt: Date.now(),
                status: 'PENDING' // Default status until they join a room
            }
        }));
        
        console.log(`Connection ${connectionId} stored successfully`);
        
        return {
            statusCode: 200,
            body: 'Connected'
        };
    } catch (error) {
        console.error('Error storing connection:', error);
        return {
            statusCode: 500,
            body: 'Failed to connect'
        };
    }
};