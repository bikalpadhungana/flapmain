// ============================================================
// DOTENV MUST BE LOADED FIRST — before any module that reads process.env
// Uses explicit path for Linux server compatibility (Passenger CWD may differ)
// ============================================================
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const connectDB = require('./config/db');
const { ALLOWED_ORIGINS, getJwtSecret, deviceAuthMode, socketAuthMode } = require('./config/security');
const { startVpsSyncWorker } = require('./workers/vpsSyncWorker');

const authRoutes = require('./routes/auth');
const deviceRoutes = require('./routes/devices');
const deviceTypeRoutes = require('./routes/deviceTypes');
const apiKeyRoutes = require('./routes/apiKeys');
const alertRuleRoutes = require('./routes/alertRules');
const fusionGroupRoutes = require('./routes/fusionGroups');
const firmwareRoutes = require('./routes/firmware');
const lockRoutes = require('./routes/locks');
const standRoutes = require('./routes/stands');
const readerRoutes = require('./routes/readers');

// Swagger config import
const swaggerDocument = require('./config/swagger.json');

const app = express();

// Fail fast if JWT_SECRET is missing (and log loudly if it is a known default).
getJwtSecret();
console.log(`[SECURITY] DEVICE_AUTH_MODE=${deviceAuthMode()} SOCKET_AUTH_MODE=${socketAuthMode()}`);

// Connect to MongoDB
connectDB()
  .then(() => {
    lockRoutes.ensureLockType().catch((e) => console.error('[LOCK] Could not register door_lock type:', e.message));
    standRoutes.ensureStandType().catch((e) => console.error('[STAND] Could not register dynamic_stand type:', e.message));
    // ============================================================
    // MQTT DISABLED for shared hosting deployment (port 1883 blocked)
    // None of the IoT devices use MQTT — they all use HTTP POST.
    // To re-enable: uncomment the two lines below and install aedes/mqtt.
    // ============================================================
    // const { initMqttIngestion } = require('./services/mqttIngestion');
    // initMqttIngestion();
    // const { startBroker } = require('./mqtt/broker');
    // startBroker();

    // Spin up Offline Queue Sync Daemon (Phase 2 IoT Architecture)
    // Only run the Store-and-Forward Sync if this node is acting as an Edge Gateway.
    // If it is the Cloud VPS, it does not need to sync to itself!
    const nodeRole = process.env.NODE_ROLE || 'cloud';
    if (nodeRole === 'edge') {
      startVpsSyncWorker();
    } else {
      console.log('[SYSTEM] Running in CLOUD role. Offline Queue Sync Daemon disabled.');
    }
  })
  .catch((err) => {
    console.error('Database connection failed, services not started:', err);
  });

// Standard security & utility middlewares
app.use(helmet({
  // Disable CSP for swagger UI static pages resources loading compatibility
  contentSecurityPolicy: false,
}));

// Configure CORS for local development and production
app.use(cors({
  origin: ALLOWED_ORIGINS,
  credentials: true
}));

// Body parsing: telemetry/JSON payloads are tiny, so keep a 1MB cap globally.
// Only the camera upload endpoint needs large bodies (JPEG frames / base64).
const smallJson = express.json({ limit: '1mb' });
const largeJson = express.json({ limit: '10mb' });
app.use((req, res, next) => (req.path.endsWith('/camera/upload') ? largeJson : smallJson)(req, res, next));
app.use(express.urlencoded({ limit: '1mb', extended: true }));
app.use(express.raw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '10mb' }));

// Graceful JSON & body parser error handler for device payloads containing control characters
app.use((err, req, res, next) => {
  if (err && (err.status === 400 || err.type === 'entity.parse.failed' || err instanceof SyntaxError || err.name === 'SyntaxError' || 'body' in err)) {
    console.warn(`[INGEST WARNING] Caught malformed payload error from ${req.ip}:`, err.message);
    return res.status(400).json({ status: 'error', message: 'Malformed JSON or body payload', detail: err.message });
  }
  next(err);
});

// Normalize double slashes in URLs from embedded devices
app.use((req, res, next) => {
  if (req.url && req.url.includes('//')) {
    req.url = req.url.replace(/\/+/g, '/');
  }
  next();
});

// Swagger Docs Route
app.use('/api/v1/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// App Routes (prefixed with /api as requested and direct /v1)
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/devices', deviceRoutes);
app.use('/v1/devices', deviceRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/v1/device-types', deviceTypeRoutes);
app.use('/api/v1/api-keys', apiKeyRoutes);
app.use('/api/v1/alerts/rules', alertRuleRoutes);
app.use('/api/v1/fusion-groups', fusionGroupRoutes);
// OTA firmware updates (dashboard + devices; see routes/firmware.js)
app.use('/api/v1/firmware', firmwareRoutes);
app.use('/v1/firmware', firmwareRoutes);
// Door locks (dashboard + lock hardware; see routes/locks.js)
app.use('/api/v1/locks', lockRoutes);
app.use('/v1/locks', lockRoutes);
// Dynamic stands (dashboard-controlled signs; see routes/stands.js)
app.use('/api/v1/stands', standRoutes);
app.use('/v1/stands', standRoutes);
// Colour card reader screens + cardholder photos (see routes/readers.js)
app.use('/api/v1/readers', readerRoutes);
app.use('/v1/readers', readerRoutes);

// Tap Device & Tag API Compatibility Routes
app.use('/api/device', deviceRoutes);
app.use('/api/tags', deviceRoutes);


// ============================================================
// Serve React Frontend (production static build)
// Dynamically locate the build folder based on deployment environment
// ============================================================
const fs = require('fs');
let clientBuildPath = path.join(__dirname, '../client/build'); // Original standard structure
if (!fs.existsSync(clientBuildPath)) {
  clientBuildPath = path.join(__dirname, '../client/build'); // User's custom backend/client/build structure
  if (!fs.existsSync(clientBuildPath)) {
    clientBuildPath = path.join(__dirname, '../../frontend/dist'); // Local Vite development structure
  }
}

console.log(`[System] Serving frontend static files from: ${clientBuildPath}`);
app.use(express.static(clientBuildPath));

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date(),
    uptime: process.uptime(),
  });
});

// API Base route for testing
app.get('/api', (req, res) => {
  res.json({
    status: 'online',
    message: 'FlapMain API is running',
    version: '1.0'
  });
});

// SPA fallback — serve index.html for all non-API frontend routes
app.get('*', (req, res) => {
  // Don't catch API routes — let them return 404 properly
  if (req.path.startsWith('/v1/') || req.path.startsWith('/api/') || req.path === '/api' || req.path === '/health') {
    return res.status(404).json({ message: 'Route not found' });
  }
  res.sendFile(path.join(clientBuildPath, 'index.html'));
});

// Port configuration
const PORT = process.env.PORT || 5051;

// Create HTTP server and initialize Socket.io
const http = require('http');
const server = http.createServer(app);
const io = require('./socket').init(server);
// Make io reachable from routes via req.app.get('io') (used by the LoRa mesh uplink/downlink routes).
app.set('io', io);

io.on('connection', (socket) => {
  console.log(`[Socket.io] Client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    console.log(`[Socket.io] Client disconnected: ${socket.id}`);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`FlapMain API server running on port ${PORT}`);
  console.log(`Local Access: http://localhost:${PORT}`);
  console.log(`API Documentation: http://localhost:${PORT}/v1/docs`);
});

module.exports = server;
