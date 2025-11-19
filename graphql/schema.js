const { buildSchema } = require('graphql');

module.exports = buildSchema(`
    type Message {
        _id: ID!
        conversationId: ID!
        senderId: User!
        text: String
        fileKey: String
        fileType: String
        timestamp: String!
    }

    type User {
        _id: ID!
        fullName: String!
        role: String!
    }

    type Conversation {
        _id: ID!
        ticketId: ID
        participants: [User!]
        lastMessageAt: String
    }

    type Query {
        messages(conversationId: ID!): [Message!]!
        conversations: [Conversation!]!
    }

    type Mutation {
        sendMessage(ticketId: ID, receiverId: ID, text: String, fileData: String, fileType: String): Message!
    }
`);