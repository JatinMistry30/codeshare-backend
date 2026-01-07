import express from 'express';
import cors from 'cors'
import { Server } from 'socket.io'
import { createServer } from 'http'
import mongoose from 'mongoose';
import dotenv from 'dotenv'
import NodeCache from 'node-cache'

dotenv.config();

const app = express();

// Create HTTP server for Socket.IO
const server = createServer(app);

// Cache for sessions with auto cleanup after 15 minutes
const sessionCache = new NodeCache({ stdTTL: 900, checkperiod: 120 })

// Initialize Socket.IO with CORS configuration
const io = new Server(server, {
    cors: {
        origin: process.env.FRONTEND_URL,
        methods: ['GET', 'POST']
    },
    // Configure socket connection settings to prevent disconnections
    pingInterval: 25000,
    pingTimeout: 60000,
})

// Middleware
app.use(cors());
app.use(express.json());

// Room data structure interface
interface Room {
    code: string,
    language: string,
    users: {
        [userId: string]: {
            username: string;
            cursor: { line: number; column: number }
            isTyping: boolean;
        }
    }
    createdAt: number;
}

// In-memory storage for active rooms
const rooms: { [roomId: string]: Room } = {};

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URL as string)
    .then(() => console.log('MongoDB connected'))
    .catch(err => {
        console.error('MongoDB error:', err.message);
        process.exit(1);
    });

// Health check endpoint
app.get('/api/health', (req, res) => {
    res.json({ status: 'Server is running!' });
});

// Create new session endpoint
app.post('/api/sessions/create', (req, res) => {
    try {
        // Generate random room ID
        const roomId = Math.random().toString(36).substring(2, 10);

        // Initialize room with default values
        rooms[roomId] = {
            code: '',
            language: 'javascript',
            users: {},
            createdAt: Date.now()
        }

        // Cache room for auto-cleanup after 15 minutes
        sessionCache.set(roomId, true);

        res.json({ roomId, expiresIn: 900 });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
})

// Get session details endpoint
app.get('/api/sessions/:roomId', (req, res) => {
    try {
        const { roomId } = req.params;

        // Return existing room data if room exists
        if (rooms[roomId]) {
            res.json({
                roomId,
                code: rooms[roomId].code,
                language: rooms[roomId].language,
                users: rooms[roomId].users,
                expiresIn: 900
            })
        } else {
            // Create new room if it doesn't exist
            rooms[roomId] = {
                code: '',
                language: 'javascript',
                users: {},
                createdAt: Date.now()
            };
            sessionCache.set(roomId, true);
            res.json({
                roomId,
                code: '',
                language: 'javascript',
                users: {},
                expiresIn: 900
            })
        }
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
})
// Get users in room endpoint
app.get('/api/sessions/:roomId/users', (req, res) => {
    try {
        const { roomId } = req.params;

        if (rooms[roomId]) {
            const users = Object.entries(rooms[roomId].users).map(([uid, user]) => ({
                userId: uid,
                username: user.username,
                cursor: user.cursor,
                isTyping: user.isTyping
            }));

            res.json({
                roomId,
                users,
                userCount: users.length
            });
        } else {
            res.json({
                roomId,
                users: [],
                userCount: 0
            });
        }
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// Close/Exit session endpoint
app.delete('/api/sessions/:roomId', (req, res) => {
    try {
        const { roomId } = req.params;

        if (rooms[roomId]) {
            // Notify all users in room
            io.to(roomId).emit('session-closed', {
                message: 'Session closed by admin'
            });

            // Delete room
            delete rooms[roomId];
            sessionCache.del(roomId);

            res.json({ message: 'Session closed' });
        } else {
            res.status(404).json({ error: 'Room not found' });
        }
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});
// Socket.IO connection handler
io.on('connection', (socket) => {
    const userId = socket.handshake.query.userId as string;
    const roomId = socket.handshake.query.roomId as string;
    const username = socket.handshake.query.username as string;

    console.log(`User connected: ${username} (${userId}) to room ${roomId}`);

    // Join the specified room
    socket.join(roomId);

    // Initialize user data in room
    if (rooms[roomId]) {
        rooms[roomId].users[userId] = {
            username,
            cursor: { line: 0, column: 0 },
            isTyping: false
        };
    }

    // Send current room state to newly connected user
    if (rooms[roomId]) {
        socket.emit('sync-state', {
            code: rooms[roomId].code,
            language: rooms[roomId].language,
            users: Object.entries(rooms[roomId].users).map(([uid, user]) => ({
                userId: uid,
                username: user.username,
                cursor: user.cursor,
                isTyping: user.isTyping,
                isYou: uid === userId
            }))
        });
        console.log(`Synced state to ${username}`);
    }

    // Notify other users about new user joining
    socket.broadcast.to(roomId).emit('user-joined', {
        userId,
        username,
        users: Object.entries(rooms[roomId]?.users || {}).map(([uid, user]) => ({
            userId: uid,
            username: user.username
        }))
    });

    // Handle code update events
    socket.on('code-update', (data) => {
        console.log(`Received code-update from ${username}, length: ${data.code?.length || 0}`);

        if (rooms[roomId]) {
            // Update code in room
            rooms[roomId].code = data.code;

            // Update typing status if user exists
            if (rooms[roomId].users[userId]) {
                rooms[roomId].users[userId].isTyping = data.code.length > 0;
            }

            // Broadcast code changes to all other users in the room
            socket.broadcast.to(roomId).emit('code-update', {
                code: data.code,
                userId,
                username
            });

            console.log(`Broadcasted code to other users in room ${roomId}`);
        }
    });

    // Handle language change events
    socket.on('language-change', (data) => {
        if (rooms[roomId]) {
            rooms[roomId].language = data.language;

            // Notify all users about language change
            io.to(roomId).emit('language-changed', {
                language: data.language,
                userId,
                username
            });

            console.log(`Language changed to ${data.language} by ${username}`);
        }
    });

    // Handle cursor position updates
    socket.on('cursor-move', (data) => {
        if (rooms[roomId]?.users[userId]) {
            rooms[roomId].users[userId].cursor = data.cursor;

            // Broadcast cursor position to other users
            socket.broadcast.to(roomId).emit('cursor-update', {
                userId,
                username,
                cursor: data.cursor,
                color: data.color
            });
        }
    });

    // Handle typing status updates
    socket.on('typing-status', (data) => {
        if (rooms[roomId]?.users[userId]) {
            rooms[roomId].users[userId].isTyping = data.isTyping;

            // Notify all users about typing status
            io.to(roomId).emit('user-typing', {
                userId,
                username,
                isTyping: data.isTyping
            });
        }
    });

    // Handle user disconnection
    socket.on('disconnect', () => {
        console.log(`User disconnected: ${username} from room ${roomId}`);

        if (rooms[roomId]) {
            // Remove user from room
            delete rooms[roomId].users[userId];

            // Notify remaining users about disconnection
            io.to(roomId).emit('user-left', {
                userId,
                username,
                users: Object.entries(rooms[roomId].users).map(([uid, user]) => ({
                    userId: uid,
                    username: user.username
                }))
            });

            // Clean up empty rooms
            if (Object.keys(rooms[roomId].users).length === 0) {
                delete rooms[roomId];
                sessionCache.del(roomId);
                console.log(`Cleaned up empty room ${roomId}`);
            }
        }
    });
});

// Auto-cleanup expired sessions every minute
setInterval(() => {
    const expiredRooms = Object.keys(rooms).filter(roomId => {
        const room = rooms[roomId];
        if (!room) return false;

        // Check if room has exceeded 15 minute timeout
        const age = Date.now() - room.createdAt;
        return age > 900000; // 15 minutes in milliseconds
    });

    expiredRooms.forEach(roomId => {
        console.log(`Session ${roomId} expired (15 minutes)`);

        // Notify users in expired room
        io.to(roomId).emit('session-expired', {
            message: 'Session expired. Please create a new one.'
        });

        // Delete expired room
        delete rooms[roomId];
    });
}, 60000); // Check every minute

const PORT = process.env.PORT;
server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
})