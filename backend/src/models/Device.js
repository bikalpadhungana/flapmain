const mongoose = require('mongoose');

const DeviceSchema = new mongoose.Schema(
  {
    device_id: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    org_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Org',
      required: true,
    },
    device_type: {
      type: String,
      required: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    location: {
      type: String,
      default: '',
    },
    api_key_hash: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ['online', 'offline'],
      default: 'offline',
    },
    last_seen: {
      type: Date,
      default: null,
    },
    activation_status: {
      type: String,
      enum: ['pending', 'active', 'suspended'],
      default: 'pending',
    },
    node_id: {
      type: Number,
      default: null,
      index: true,
    },
    aliases: {
      type: [String],
      default: [],
    },
    category: {
      type: String,
      default: 'Physical',
    },
    ip_address: {
      type: String,
      default: '',
    },
    min_usage: {
      type: String,
      default: '',
    },
    gateway_id: {
      type: String,
      default: '',
    },
    // GPS position entered when the device is added (fixed stations, gateways)
    latitude: {
      type: Number,
      default: null,
      min: -90,
      max: 90,
    },
    longitude: {
      type: Number,
      default: null,
      min: -180,
      max: 180,
    },
    // LoRa gateways that recently received this node (most recent first, max 5)
    heard_by: {
      type: [
        {
          _id: false,
          gateway_id: String,
          rssi: Number,
          snr: Number,
          last_seen: Date,
        },
      ],
      default: [],
    },
    // Firmware the device reported on its last OTA check-in
    firmware: {
      board: { type: String, default: '' },
      version: { type: String, default: '' },
      chip: { type: String, default: '' },
      reported_at: { type: Date, default: null },
    },
    // Door locks (device_type "door_lock"): last reported state + one pending command
    lock: {
      state: { type: String, enum: ['locked', 'unlocked', 'unknown'], default: 'unknown' },
      changed_at: { type: Date, default: null },
      last_poll: { type: Date, default: null },
      pending: {
        id: { type: String, default: '' },
        action: { type: String, enum: ['unlock', 'lock', ''], default: '' },
        duration_ms: { type: Number, default: 0 },
        by: { type: String, default: '' },
        expires_at: { type: Date, default: null },
      },
    },
    // Dynamic stands (device_type "dynamic_stand"): what the screen should show
    stand: {
      content: { type: mongoose.Schema.Types.Mixed, default: null },
      version: { type: Number, default: 0 },          // bumped on every dashboard save
      shown_version: { type: Number, default: 0 },    // version the stand reports it is showing
      updated_at: { type: Date, default: null },
      updated_by: { type: String, default: '' },
      last_poll: { type: Date, default: null },
      // Business logo (stand firmware 1.3.0+): RGB565 little-endian + optional 8-bit alpha
      logo: {
        id: { type: String, default: '' },          // short hash; the stand re-downloads when it changes
        w: { type: Number, default: 0 },
        h: { type: Number, default: 0 },
        rgb: { type: Buffer, default: null },
        alpha: { type: Buffer, default: null },
        updated_at: { type: Date, default: null },
      },
      // Promo video / GIF (3.5" stand): FMJ1 (Flap MJPEG) binary cached in LittleFS
      media: {
        id: { type: String, default: '' },
        type: { type: String, default: '' },        // 'fmj1'
        w: { type: Number, default: 0 },
        h: { type: Number, default: 0 },
        fps: { type: Number, default: 0 },
        frames: { type: Number, default: 0 },
        bytes: { type: Number, default: 0 },
        data: { type: Buffer, default: null, select: false },
        updated_at: { type: Date, default: null },
      },
    },
    // Colour card readers (device_type "nfc_reader", flap_cardreader_tft 1.3.0+): idle / result
    // screen set by the business (dashboard / Flap partner key)
    screen: {
      content: { type: mongoose.Schema.Types.Mixed, default: null },
      version: { type: Number, default: 0 },
      shown_version: { type: Number, default: 0 },
      updated_at: { type: Date, default: null },
      updated_by: { type: String, default: '' },
      last_poll: { type: Date, default: null },
      logo: {
        id: { type: String, default: '' },
        w: { type: Number, default: 0 },
        h: { type: Number, default: 0 },
        rgb: { type: Buffer, default: null },
        alpha: { type: Buffer, default: null },
        updated_at: { type: Date, default: null },
      },
    },
    // Over-the-air update requested from the dashboard
    ota: {
      target: { type: mongoose.Schema.Types.ObjectId, ref: 'Firmware', default: null },
      target_version: { type: String, default: '' },
      state: {
        type: String,
        enum: ['idle', 'pending', 'downloading', 'success', 'failed'],
        default: 'idle',
      },
      message: { type: String, default: '' },
      attempts: { type: Number, default: 0 },
      updated_at: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
  }
);

// Indexes
DeviceSchema.index({ org_id: 1 });
DeviceSchema.index({ device_type: 1, node_id: 1 });
DeviceSchema.index({ aliases: 1 });

module.exports = mongoose.model('Device', DeviceSchema);
