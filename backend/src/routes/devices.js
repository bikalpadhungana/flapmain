const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const Device = require('../models/Device');
const DeviceType = require('../models/DeviceType');
const Reading = require('../models/Reading');
const TapLog = require('../models/TapLog');
const Org = require('../models/Org');
const FusionGroup = require('../models/FusionGroup');
const MeshMessage = require('../models/MeshMessage');
const {
  authenticateUser,
  authenticateUserOrApiKey,
  checkDeviceKey,
  enforceDeviceAuth,
  extractDeviceKey,
  requireDeviceOrUser,
  authenticateUserOrKeyScope,
} = require('../middleware/auth');
const { deviceAuthMode } = require('../config/security');
const { evaluateAlertRules } = require('../services/alertEngine');
const { checkOutboundUrl, postJson } = require('../services/outboundUrl');
const { lookupCardHolder, lookupPhoneHolder, cleanPhoneAuth, accessCheck } = require('../services/flapCardLookup');
const { photoForTap } = require('../services/readerPhoto');
const { readingTimeFrom, isDuplicatePacket, mergeHeardBy, heardByStale, recordDiscovery } = require('../services/meshIngest');
const { parseMeshText, utf8Truncate, radioNodeOf, WALKIE_NAMES } = require('../services/meshText');
const DiscoveredNode = require('../models/DiscoveredNode');
const PendingReading = require('../models/PendingReading');

const router = express.Router();

// Helper to hash API keys using SHA-256
const hashKey = (key) => {
  return crypto.createHash('sha256').update(key).digest('hex');
};

// Active card tap & Fusion Group session store for linking NFC Card Taps to Height & Weight Scale readings
const activeFusionSessions = {}; // fusionGroupId -> session
let activeTapSession = null;

// Active device trigger sessions (initiated via ScaleMonitor UI or external platform API triggers)
const activeTriggerSessions = {}; // device_id -> triggerSession

// Schema registry changes rarely; cache lookups instead of hitting Mongo per packet.
const DEVICE_TYPE_CACHE_TTL_MS = 60 * 1000;
const deviceTypeCache = new Map();
const getDeviceTypeSchema = async (deviceType) => {
  const hit = deviceTypeCache.get(deviceType);
  if (hit && hit.exp > Date.now()) return hit.doc;
  const doc = await DeviceType.findOne({ device_type: deviceType });
  deviceTypeCache.set(deviceType, { doc, exp: Date.now() + DEVICE_TYPE_CACHE_TTL_MS });
  return doc;
};

// Only write last_seen when it is stale; avoids a DB write per telemetry packet.
const LAST_SEEN_WRITE_INTERVAL_MS = 15 * 1000;

const SESSION_TTL_MS = 300000;
const hasLiveTapSession = () =>
  (activeTapSession && Date.now() - activeTapSession.timestamp < SESSION_TTL_MS) ||
  Object.keys(activeFusionSessions).length > 0;

// Strip secrets before a tap record leaves the server (socket / HTTP).
const publicTap = (rec) => {
  if (!rec) return rec;
  const obj = typeof rec.toObject === 'function' ? rec.toObject() : { ...rec };
  delete obj.api_key;
  return obj;
};

// Neutralise spreadsheet formula injection and quote CSV cells.
const csvCell = (v) => {
  if (v === undefined || v === null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};


// GPS from a request body. Returns { ok, latitude, longitude, error }; empty = null.
const parseGps = (body) => {
  const out = { ok: true };
  for (const [key, max] of [['latitude', 90], ['longitude', 180]]) {
    if (!(key in body)) continue;
    const v = body[key];
    if (v === null || v === '') { out[key] = null; continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n < -max || n > max) return { ok: false, error: `${key} must be a number between -${max} and ${max}` };
    out[key] = n;
  }
  return out;
};

// LoRa node numbers travel as one byte in the radio packet (1..255).
const LORA_NODE_TYPES = new Set(['weather_station_v1', 'walkie_talkie_v1', 'lora_repeater_v1']);
const invalidLoraNodeId = (deviceType, nodeId) =>
  nodeId !== null && nodeId !== undefined && LORA_NODE_TYPES.has(String(deviceType || '').toLowerCase()) &&
  (!Number.isInteger(nodeId) || nodeId < 1 || nodeId > 255);

// Best guess of a device type from an unregistered device's first packet.
const guessDeviceType = (body, deviceId) => {
  const declared = String((body && body.device_type) || '').toLowerCase();
  if (declared) return declared;
  const id = String(deviceId || '');
  if (body.wind_speed !== undefined || body.wind_direction !== undefined || /aws|weather/i.test(id)) return 'weather_station_v1';
  if (body.stream_url !== undefined || /cam/i.test(id)) return 'esp32_cam_v1';
  return 'weight_scale_v1';
};

// Unknown devices are listed under "Discovered devices" until an admin adds them.
// AUTO_PROVISION_DEVICES=true restores the old behaviour (create them automatically).
const autoProvisionEnabled = () => String(process.env.AUTO_PROVISION_DEVICES || '').toLowerCase() === 'true';

// Telemetry Ingestion Handler (for ESP8266 Height+Weight Hardware and REST Clients)
const processTelemetry = async (req, res) => {
  const device_id = req.params.device_id || req.headers['x-device-id'] || req.headers['device_id'] || req.body.device_id;
  const deviceKey = req.headers['x-device-key'] || req.headers['x-api-key'] || req.body.api_key || req.body.device_key;

  if (!device_id) {
    return res.status(400).json({ status: 'error', message: 'Device ID missing in request' });
  }

  try {
    // 1. Fetch device registry with multi-strategy resolution (device_id, aliases, LoRa mesh node_id)
    let device = await Device.findOne({ device_id });
    if (!device) {
      device = await Device.findOne({ aliases: device_id });
    }

    const originNode = (req.body.mesh_origin_node !== undefined) 
      ? Number(req.body.mesh_origin_node) 
      : (req.headers['x-origin-node'] ? Number(req.headers['x-origin-node']) : null);

    if (!device && originNode) {
      device = await Device.findOne({
        $or: [
          { node_id: originNode },
          { device_id: `flap-flap-aws-${String(originNode).padStart(3, '0')}-node` },
          { device_id: `flap-aws-${String(originNode).padStart(3, '0')}` },
          { device_id: `flap-aws-${originNode}` },
          { aliases: `node-${originNode}` },
          { aliases: `flap-aws-${originNode}` }
        ]
      });
      if (device) {
        console.log(`[MESH TELEMETRY ROUTED]: LoRa origin node #${originNode} matched registered station '${device.name}' (${device.device_id}) at '${device.location}'`);
      }
    }

    // Device authentication (DEVICE_AUTH_MODE: off | warn | enforce).
    // A device may use its own key, or a relay key of another active device in the
    // same org (the LoRa gateway forwards all mesh nodes with its own key).
    const keyCheck = await checkDeviceKey(device, deviceKey);
    if (device && !enforceDeviceAuth(req, res, keyCheck, `telemetry for ${device_id}`)) return;

    let discoveryOrg = null;
    if (!device && !autoProvisionEnabled()) {
      // Same trust rule as auto-provisioning: in enforce mode only a known relay key.
      if (!keyCheck.ok && !enforceDeviceAuth(req, res, keyCheck, `discovery of ${device_id}`)) return;
      discoveryOrg = keyCheck.relay
        ? await Org.findById(keyCheck.relay.org_id)
        : ((await Org.findOne({ slug: 'flap' })) || (await Org.findOne()));
      if (!discoveryOrg) return res.status(404).json({ status: 'error', message: 'Device not registered' });
    }

    if (!device && !discoveryOrg) {
      // Auto-provisioning from an unauthenticated public endpoint lets anyone
      // create devices. In enforce mode only a known relay (gateway) may do it.
      if (!keyCheck.ok && !enforceDeviceAuth(req, res, keyCheck, `auto-provision of ${device_id}`)) return;
      const defaultOrg = keyCheck.relay
        ? await Org.findById(keyCheck.relay.org_id)
        : ((await Org.findOne({ slug: 'flap' })) || (await Org.findOne()));
      if (defaultOrg) {
        // Never fall back to a shared, well-known key.
        const keyToHash = deviceKey || crypto.randomBytes(24).toString('hex');
        let detectedType = (req.body.device_type || '').toLowerCase();
        if (!detectedType) {
          if (req.body.wind_speed !== undefined || req.body.wind_direction !== undefined || device_id.includes('aws') || device_id.includes('weather')) {
            detectedType = 'weather_station_v1';
          } else if (req.body.stream_url !== undefined || device_id.includes('cam')) {
            detectedType = 'esp32_cam_v1';
          } else {
            detectedType = 'weight_scale_v1';
          }
        }
        
        let displayName = `Height & Weight Scale (${device_id})`;
        let displayLocation = 'Main Station';
        let assignedNodeId = originNode || null;
        let aliasesList = [device_id];

        if (detectedType === 'weather_station_v1') {
          const knownStations = {
            1: { name: 'Manung Dada Weather Station (Node #1)', location: 'Manung Dada' },
            2: { name: 'Damauli Bazar Weather Station (Node #2)', location: 'Damauli Bazar' },
            3: { name: 'Kalupada Dada Kathmandu Weather Station (Node #3)', location: 'Kalupada Dada Kathmandu' },
            4: { name: 'Chandragiri Hill Kathmandu Weather Station (Node #4)', location: 'Chandragiri Hill Kathmandu' }
          };

          if (assignedNodeId && knownStations[assignedNodeId]) {
            displayName = knownStations[assignedNodeId].name;
            displayLocation = knownStations[assignedNodeId].location;
          } else if (assignedNodeId) {
            displayName = `Weather Station (Node #${assignedNodeId})`;
            displayLocation = `Station Site #${assignedNodeId}`;
          } else {
            displayName = `FlapMain Weather Station Pro (${device_id})`;
          }

          if (assignedNodeId) {
            aliasesList.push(`flap-aws-${String(assignedNodeId).padStart(3, '0')}`);
            aliasesList.push(`flap-flap-aws-${String(assignedNodeId).padStart(3, '0')}-node`);
            aliasesList.push(`node-${assignedNodeId}`);
          }
        } else if (detectedType === 'esp32_cam_v1') {
          displayName = `ESP32-CAM Live Surveillance (${device_id})`;
        }

        device = await Device.create({
          device_id,
          org_id: defaultOrg._id,
          device_type: detectedType,
          name: displayName,
          location: displayLocation,
          node_id: assignedNodeId,
          aliases: aliasesList,
          category: 'Physical',
          api_key_hash: hashKey(keyToHash),
          status: 'online',
          activation_status: 'active',
        });
        console.log(`[AUTO-PROVISIONED ${detectedType.toUpperCase()} DEVICE]: ${device_id} mapped to "${displayName}" at "${displayLocation}"`);
      } else {
        return res.status(404).json({ status: 'error', message: 'Device not registered' });
      }
    }

    if (device && device.activation_status !== 'active') {
      return res.status(403).json({ status: 'error', message: 'Device pending activation' });
    }

    // 2. Fetch device schema
    const schemaDoc = await getDeviceTypeSchema(device ? device.device_type : guessDeviceType(req.body, device_id));

    // 3. Validate payload fields — unpack both top-level and nested data/payload wrappers
    const rawData = (typeof req.body.data === 'object' && req.body.data !== null) ? req.body.data : {};
    const rawPayload = (typeof req.body.payload === 'object' && req.body.payload !== null) ? req.body.payload : {};
    const body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) ? req.body : {};
    const payload = { ...rawData, ...rawPayload, ...body };
    const validatedPayload = {};

    if (schemaDoc && schemaDoc.fields) {
      for (const [fieldName, fieldDef] of schemaDoc.fields.entries()) {
        const val = payload[fieldName];
        if (val === undefined || val === null) continue;

        if (fieldDef.type === 'number') {
          const num = Number(val);
          if (!isNaN(num)) validatedPayload[fieldName] = num;
        } else if (fieldDef.type === 'boolean') {
          validatedPayload[fieldName] = Boolean(val);
        } else if (fieldDef.type === 'string') {
          validatedPayload[fieldName] = String(val);
        }
      }
    }

    // Direct fallback mapping for height & weight sensors
    if (payload.weight_kg !== undefined) validatedPayload.weight_kg = Number(payload.weight_kg);
    if (payload.height_cm !== undefined) validatedPayload.height_cm = Number(payload.height_cm);

    // Direct fallback mapping for Weather Station sensors
    if (payload.wind_speed !== undefined) validatedPayload.wind_speed = Number(payload.wind_speed);
    if (payload.wind_direction !== undefined) validatedPayload.wind_direction = String(payload.wind_direction);
    if (payload.temperature !== undefined) validatedPayload.temperature = Number(payload.temperature);
    if (payload.humidity !== undefined) validatedPayload.humidity = Number(payload.humidity);
    if (payload.pressure !== undefined) validatedPayload.pressure = Number(payload.pressure);
    if (payload.altitude !== undefined) validatedPayload.altitude = Number(payload.altitude);
    if (payload.light !== undefined) validatedPayload.light = Number(payload.light);
    if (payload.rain_tips !== undefined) validatedPayload.rain_tips = Number(payload.rain_tips);
    if (payload.rain_mm !== undefined) validatedPayload.rain_mm = Number(payload.rain_mm);
    if (payload.rainfall !== undefined) validatedPayload.rainfall = Number(payload.rainfall);

    // Auto-extract rainfall if payload text_msg contains "RAIN:xx.xx"
    if (payload.text_msg && typeof payload.text_msg === 'string' && payload.text_msg.startsWith('RAIN:')) {
      const parsedRain = parseFloat(payload.text_msg.slice(5));
      if (!isNaN(parsedRain)) {
        if (validatedPayload.rain_tips === undefined) validatedPayload.rain_tips = parsedRain;
        if (validatedPayload.rain_mm === undefined) validatedPayload.rain_mm = parsedRain;
      }
    }

    if (payload.mq3_gas !== undefined) validatedPayload.mq3_gas = Number(payload.mq3_gas);
    if (payload.mq9_gas !== undefined) validatedPayload.mq9_gas = Number(payload.mq9_gas);
    // MQ-2 smoke / LPG sensor and the gas-based air quality index (ESP32 AWS 1.2.0+)
    for (const key of ['mq2_gas', 'aqi', 'co_ppm', 'smoke_ppm']) {
      if (payload[key] !== undefined && Number.isFinite(Number(payload[key]))) validatedPayload[key] = Number(payload[key]);
    }
    // Over LoRa these ride in the weather packet's text: "RAIN:1.23;MQ2:456;AQI:87"
    if (typeof payload.text_msg === 'string' && payload.text_msg.startsWith('RAIN:')) {
      for (const [tag, key] of [['MQ2', 'mq2_gas'], ['AQI', 'aqi']]) {
        const m = payload.text_msg.match(new RegExp(`(?:^|;)${tag}:(-?\\d+(?:\\.\\d+)?)`));
        if (m && validatedPayload[key] === undefined) validatedPayload[key] = Number(m[1]);
      }
    }
    if (validatedPayload.aqi !== undefined && !(validatedPayload.aqi >= 0 && validatedPayload.aqi <= 500)) delete validatedPayload.aqi;
    if (payload.battery_mv !== undefined) validatedPayload.battery_mv = Number(payload.battery_mv);
    if (payload.mesh_origin_node !== undefined) validatedPayload.mesh_origin_node = Number(payload.mesh_origin_node);
    if (payload.target_node !== undefined) validatedPayload.target_node = Number(payload.target_node);
    if (payload.mesh_hops_left !== undefined) validatedPayload.mesh_hops_left = Number(payload.mesh_hops_left);
    if (payload.alert_level !== undefined) validatedPayload.alert_level = Number(payload.alert_level);
    if (payload.text_msg !== undefined) validatedPayload.text_msg = String(payload.text_msg);
    if (payload.snr !== undefined) validatedPayload.snr = Number(payload.snr);
    if (payload.time !== undefined) validatedPayload.time = String(payload.time);
    if (payload.ap_bssid !== undefined) validatedPayload.ap_bssid = String(payload.ap_bssid);

    // Direct fallback mapping for ESP32-CAM Camera devices
    if (payload.stream_url !== undefined) validatedPayload.stream_url = String(payload.stream_url);
    if (payload.capture_url !== undefined) validatedPayload.capture_url = String(payload.capture_url);
    if (payload.ip_address !== undefined) validatedPayload.ip_address = String(payload.ip_address);
    if (payload.status !== undefined) validatedPayload.status = String(payload.status);
    if (payload.rssi !== undefined) validatedPayload.rssi = Number(payload.rssi);

    // =========================================================================
    // MULTI-TIER DATA LEVELING ENGINE (Battery %, RF Signal, Severity & Indices)
    // =========================================================================
    // 1. Battery Voltage Leveling & Percentage (Li-Ion / LiPo curve 3.3V - 4.2V)
    if (validatedPayload.battery_mv !== undefined) {
      const mv = validatedPayload.battery_mv;
      let pct = 0;
      if (mv >= 4200) pct = 100;
      else if (mv <= 3300) pct = 0;
      else pct = Math.round(((mv - 3300) / (4200 - 3300)) * 100);
      validatedPayload.battery_pct = pct;

      if (pct >= 75) validatedPayload.battery_level = 'GOOD';
      else if (pct >= 25) validatedPayload.battery_level = 'NORMAL';
      else if (pct >= 10) validatedPayload.battery_level = 'LOW';
      else validatedPayload.battery_level = 'CRITICAL';
    }

    // 2. RF Signal Quality Leveling (LoRa RSSI)
    if (validatedPayload.rssi !== undefined) {
      const r = validatedPayload.rssi;
      if (r >= -75) validatedPayload.signal_level = 'EXCELLENT';
      else if (r >= -90) validatedPayload.signal_level = 'GOOD';
      else if (r >= -105) validatedPayload.signal_level = 'FAIR';
      else validatedPayload.signal_level = 'POOR';
    }

    // 3. Alert / Severity Level Classification
    const alertLvl = validatedPayload.alert_level !== undefined ? Number(validatedPayload.alert_level) : 0;
    const alertNames = ['NORMAL', 'INFO', 'WARNING', 'CRITICAL', 'SOS'];
    validatedPayload.alert_level_name = alertNames[alertLvl] || 'NORMAL';

    // 4. Wind Speed Beaufort Leveling
    if (validatedPayload.wind_speed !== undefined) {
      const ws = validatedPayload.wind_speed;
      if (ws < 5) validatedPayload.wind_level = 'CALM';
      else if (ws < 20) validatedPayload.wind_level = 'LIGHT';
      else if (ws < 38) validatedPayload.wind_level = 'MODERATE';
      else if (ws < 61) validatedPayload.wind_level = 'STRONG';
      else validatedPayload.wind_level = 'GALE';
    }

    // 5. Air Quality & Gas Hazard Leveling
    if (validatedPayload.aqi !== undefined) {
      // Gas-based AQI computed on the station (US EPA scale, CO + smoke)
      const aqi = validatedPayload.aqi;
      const cats = [[50, 'GOOD', 'CLEAN'], [100, 'MODERATE', 'MODERATE'], [150, 'UNHEALTHY_SENSITIVE', 'UNHEALTHY'],
        [200, 'UNHEALTHY', 'UNHEALTHY'], [300, 'VERY_UNHEALTHY', 'HAZARDOUS'], [Infinity, 'HAZARDOUS', 'HAZARDOUS']];
      const [, category, level] = cats.find(([max]) => aqi <= max);
      validatedPayload.aqi_category = category;
      validatedPayload.air_quality_level = level;
    } else if (validatedPayload.mq9_gas !== undefined || validatedPayload.mq3_gas !== undefined || validatedPayload.mq2_gas !== undefined) {
      const gas = Math.max(validatedPayload.mq9_gas || 0, validatedPayload.mq3_gas || 0, validatedPayload.mq2_gas || 0);
      if (gas < 250) validatedPayload.air_quality_level = 'CLEAN';
      else if (gas < 500) validatedPayload.air_quality_level = 'MODERATE';
      else if (gas < 750) validatedPayload.air_quality_level = 'UNHEALTHY';
      else validatedPayload.air_quality_level = 'HAZARDOUS';
    }

    // 6. Heat Index / Feels-like Temperature (°C)
    if (validatedPayload.temperature !== undefined && validatedPayload.humidity !== undefined) {
      const T = validatedPayload.temperature;
      const R = validatedPayload.humidity;
      if (T >= 20) {
        const c1 = -8.78469475556, c2 = 1.61139411, c3 = 2.33854883889;
        const c4 = -0.14611605, c5 = -0.012308094, c6 = -0.0164248277778;
        const c7 = 0.002211732, c8 = 0.00072546, c9 = -0.000003582;
        const hi = c1 + (c2 * T) + (c3 * R) + (c4 * T * R) + (c5 * T * T) + (c6 * R * R) + (c7 * T * T * R) + (c8 * T * R * R) + (c9 * T * T * R * R);
        validatedPayload.heat_index = Number(hi.toFixed(1));
      } else {
        validatedPayload.heat_index = T;
      }
    }

    if (Object.keys(validatedPayload).length === 0) {
      return res.status(400).json({ status: 'error', message: 'Payload contains no valid schema fields' });
    }

    // Mesh metadata: which gateway received it, when, and the packet's message ID.
    const readingTime = readingTimeFrom(req.body);
    const gatewayId = String(req.body.gateway_id || req.headers['x-gateway-id'] || '').slice(0, 64);
    const msgId = req.body.msg_id ?? req.body.mesh_msg_id;
    const isMeshPacket = !!gatewayId || (originNode !== null && Number.isFinite(originNode));
    if (gatewayId) validatedPayload.gateway_id = gatewayId;
    if (msgId !== undefined && msgId !== null && Number.isFinite(Number(msgId))) validatedPayload.msg_id = Number(msgId);

    if (!device) {
      await recordDiscovery({
        orgId: discoveryOrg._id,
        reportedDeviceId: device_id,
        originNode: Number.isFinite(originNode) ? originNode : null,
        typeGuess: guessDeviceType(req.body, device_id),
        payload: validatedPayload,
        gatewayId,
        rssi: validatedPayload.rssi,
        snr: validatedPayload.snr,
        when: readingTime,
      });
      return res.status(202).json({
        status: 'pending',
        message: 'Device not registered yet; it is listed under Discovered devices in the dashboard',
      });
    }

    // The same radio packet may arrive through several gateways: keep it once.
    if (isMeshPacket) {
      const nodeKey = `${device._id}:${Number.isFinite(originNode) ? originNode : ''}`;
      if (isDuplicatePacket(nodeKey, validatedPayload.msg_id, validatedPayload)) {
        if (heardByStale(device.heard_by, gatewayId)) {
          await Device.updateOne({ _id: device._id }, { $set: { heard_by: mergeHeardBy(device.heard_by, gatewayId, validatedPayload.rssi, validatedPayload.snr) } });
        }
        return res.status(200).json({ status: 'duplicate', message: 'Packet already received via another gateway' });
      }
    }

    // 4. Link with active card tap session & Fusion Group
    // Skip the FusionGroup query entirely when no tap session is live (the common
    // case for weather stations) — it previously ran on every telemetry packet.
    let matchedSession = activeTapSession;
    if (hasLiveTapSession()) {
      try {
        const fusionGroup = await FusionGroup.findOne({ device_ids: device_id }).select('_id').lean();
        if (fusionGroup && activeFusionSessions[fusionGroup._id.toString()]) {
          matchedSession = activeFusionSessions[fusionGroup._id.toString()];
        }
      } catch (fErr) {
        console.warn('Error querying Fusion Group for scale telemetry:', fErr.message);
      }
    }

    if (matchedSession && (Date.now() - matchedSession.timestamp < 300000)) {
      validatedPayload.tapped_user_flapid = matchedSession.flapid;
      validatedPayload.tapped_card_uid = matchedSession.uid;
      if (matchedSession.userInfo) {
        validatedPayload.tapped_user_name = matchedSession.userInfo.name || matchedSession.userInfo.username || matchedSession.userInfo.primaryFlapid;
      }
      if (matchedSession.group_id) {
        validatedPayload.fusion_group_id = matchedSession.group_id;
        validatedPayload.fusion_group_name = matchedSession.group_name;
      }

      matchedSession.status = 'completed';
      matchedSession.lastMeasurement = {
        weight_kg: validatedPayload.weight_kg,
        height_cm: validatedPayload.height_cm,
        timestamp: Date.now()
      };

      console.log(`[SENSOR FUSION CORRELATION SUCCESS]: Paired scale measurement (${validatedPayload.weight_kg}kg, ${validatedPayload.height_cm || 0}cm) with user ${validatedPayload.tapped_user_name || matchedSession.flapid} in group '${matchedSession.group_name || 'Workstation'}'`);
    }

    // Check if an active trigger session exists for this device (e.g. initiated from ScaleMonitor or external API)
    const triggerSession = activeTriggerSessions[device_id];
    if (triggerSession && (Date.now() - triggerSession.timestamp < 300000)) {
      validatedPayload.external_user_id = triggerSession.external_user_id;
      if (triggerSession.user_name) {
        validatedPayload.tapped_user_name = triggerSession.user_name;
      }
      validatedPayload.trigger_session_id = triggerSession.session_id;

      triggerSession.status = 'completed';
      triggerSession.lastReading = {
        weight_kg: validatedPayload.weight_kg,
        height_cm: validatedPayload.height_cm,
        timestamp: new Date().toISOString()
      };

      console.log(`[DEVICE TRIGGER MEASUREMENT COMPLETED]: Scale ${device_id} completed reading for user ${triggerSession.external_user_id} (${validatedPayload.weight_kg}kg, ${validatedPayload.height_cm || 0}cm)`);

      // Asynchronously post measurement data to external platform callback URL if configured
      if (triggerSession.callback_url) {
        const callbackUrl = triggerSession.callback_url;
        const callbackPayload = {
          event: 'scale.measurement_completed',
          session_id: triggerSession.session_id,
          device_id,
          external_user_id: triggerSession.external_user_id,
          user_name: triggerSession.user_name || triggerSession.external_user_id,
          weight_kg: validatedPayload.weight_kg,
          height_cm: validatedPayload.height_cm,
          bmi: (validatedPayload.height_cm > 0 && validatedPayload.weight_kg > 0)
            ? Number((validatedPayload.weight_kg / Math.pow(validatedPayload.height_cm / 100, 2)).toFixed(1))
            : null,
          timestamp: new Date().toISOString()
        };

        // Fire-and-forget POST to the external platform (SSRF-guarded, 5s timeout)
        postJson(callbackUrl, callbackPayload).then((r) => {
          if (r.ok) console.log(`[EXTERNAL WEBHOOK DELIVERED]: Posted reading to ${callbackUrl} (HTTP ${r.status})`);
          else console.warn(`[EXTERNAL WEBHOOK ERROR]: ${callbackUrl}: ${r.error || `HTTP ${r.status}`}`);
        });
      }
    }

    // 5. Write to time-series DB
    const reading = await Reading.create({
      timestamp: readingTime,
      device_id: device.device_id,
      org_id: device.org_id,
      device_type: device.device_type,
      payload: validatedPayload,
    });

    // 6. Update device connection stats (throttled)
    const heardStale = heardByStale(device.heard_by, gatewayId);
    if (heardStale || device.status !== 'online' || !device.last_seen || Date.now() - new Date(device.last_seen).getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
      const set = { status: 'online', last_seen: new Date() };
      if (gatewayId) set.heard_by = mergeHeardBy(device.heard_by, gatewayId, validatedPayload.rssi, validatedPayload.snr);
      await Device.updateOne({ _id: device._id }, { $set: set });
    }

    // Emit Socket.io event for real-time dashboards
    try {
      const io = require('../socket').getIO();
      const enrichedReading = reading.toObject ? reading.toObject() : { ...reading };
      enrichedReading.station_name = device.name;
      enrichedReading.station_location = device.location;
      enrichedReading.node_id = device.node_id || validatedPayload.mesh_origin_node || 1;

      if (validatedPayload.wind_speed !== undefined || validatedPayload.wind_direction !== undefined || device.device_type === 'weather_station_v1') {
        io.emit('new_weather_reading', enrichedReading);
      } else if (validatedPayload.stream_url !== undefined || device.device_type === 'esp32_cam_v1') {
        io.emit('new_camera_reading', enrichedReading);
      } else {
        io.emit('new_scale_reading', enrichedReading);
      }
      io.emit('new_telemetry', enrichedReading);

      // Emit dedicated new_sos_alert if telemetry contains active emergency alert level
      if (validatedPayload.alert_level > 0 || (validatedPayload.text_msg && /sos|emergency/i.test(validatedPayload.text_msg))) {
        io.emit('new_sos_alert', {
          _id: reading._id,
          source: 'telemetry',
          source_type: device.device_type === 'weather_station_v1' ? 'Weather Station AWS' : 'Hardware Node',
          device_id: device.device_id,
          device_name: device.name,
          origin_node: validatedPayload.mesh_origin_node || 1,
          target_node: validatedPayload.target_node || 0,
          alert_level: validatedPayload.alert_level || 2,
          alert_level_name: validatedPayload.alert_level_name || (validatedPayload.alert_level > 1 ? 'EMERGENCY SOS' : 'WARNING'),
          message: validatedPayload.text_msg || `Emergency SOS Alert triggered on ${device.name || device.device_id} (Node #${validatedPayload.mesh_origin_node || 1})`,
          timestamp: reading.timestamp,
          battery_mv: validatedPayload.battery_mv,
          battery_pct: validatedPayload.battery_pct,
          rssi: validatedPayload.rssi,
          snr: validatedPayload.snr,
          temperature: validatedPayload.temperature,
          wind_speed: validatedPayload.wind_speed,
          mq9_gas: validatedPayload.mq9_gas
        });
      }

      if (triggerSession) {
        io.emit('scale_measurement_completed', {
          device_id,
          session_id: triggerSession.session_id,
          external_user_id: triggerSession.external_user_id,
          user_name: triggerSession.user_name,
          reading: validatedPayload,
          external_forwarded: !!triggerSession.callback_url
        });
      }
    } catch (wsErr) {
      console.warn('Could not emit Socket.io event:', wsErr.message);
    }

    // 7. Alert rules (fire-and-forget; previously only evaluated in the disabled MQTT path)
    let ioRef = null;
    try { ioRef = require('../socket').getIO(); } catch (_) { /* not initialised */ }
    evaluateAlertRules(device, validatedPayload, ioRef);

    res.status(201).json({ status: 'ok', message: 'Telemetry reading logged successfully', reading });
  } catch (error) {
    console.error('REST ingestion error:', error);
    res.status(500).json({ status: 'error', message: 'Server error processing telemetry ingestion' });
  }
};

// @route   GET /ping
// @desc    Ping device health check endpoint
// @access  Public
router.get('/ping', (req, res) => {
  res.json({
    status: 'online',
    message: 'Device interface reachable',
    timestamp: new Date(),
    ip: req.ip,
  });
});

// In-memory Camera Frame Cache, Flash State & MJPEG Stream Subscriber Map
const latestCameraFrames = {};
const cameraStreamSubscribers = {};
const cameraFlashState = {};

// @route   POST /v1/devices/:device_id/control
// @route   POST /api/v1/devices/:device_id/control
// @desc    Control device hardware parameters (e.g. Flash LED ON/OFF)
// @access  Public / Private
const CONTROL_VARIABLES = new Set(['flash', 'led', 'led_intensity', 'framesize', 'quality', 'brightness', 'contrast']);
const SAFE_HOST = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;

router.post('/:device_id/control', authenticateUser, async (req, res) => {
  const { device_id } = req.params;
  const variable = String(req.body.variable || req.body.var || 'flash');
  const val = req.body.val !== undefined ? Number(req.body.val) : (req.body.flash ? 1 : 0);
  if (!CONTROL_VARIABLES.has(variable) || !Number.isFinite(val)) {
    return res.status(400).json({ status: 'error', message: 'Unsupported control variable or value' });
  }

  if (variable === 'flash' || variable === 'led' || variable === 'led_intensity') {
    cameraFlashState[device_id] = val;
  }

  // Attempt direct local IP HTTP request to device if IP is stored
  try {
    const deviceDoc = await Device.findOne({ device_id, org_id: req.org_id });
    if (!deviceDoc) {
      return res.status(404).json({ status: 'error', message: 'Device not found' });
    }
    const lastTel = await Reading.findOne({ device_id }).sort({ timestamp: -1 });
    const ip = (lastTel && lastTel.payload && lastTel.payload.ip_address) || deviceDoc.ip_address;
    if (ip && SAFE_HOST.test(ip)) {
      fetch(`http://${ip}/control?var=${encodeURIComponent(variable)}&val=${val}`).catch(() => {});
      fetch(`http://${ip}/control?var=flash&val=${val}`).catch(() => {});
      fetch(`http://${ip}/control?var=led_intensity&val=${val}`).catch(() => {});
    }
  } catch (err) {
    console.warn('Direct camera IP control fetch warning:', err.message);
  }

  try {
    const io = require('../socket').getIO();
    io.emit('camera_control_updated', { device_id, variable, val });
  } catch (e) {}

  res.json({ status: 'ok', message: `Control parameter '${variable}' set to ${val} for ${device_id}`, device_id, variable, val });
});

// @route   POST /v1/devices/camera/upload
// @desc    Direct JPEG image frame upload endpoint for ESP32-CAM and remote clients
// @access  Public (Authenticated via Device Headers or Query)
router.post('/camera/upload', requireDeviceOrUser, async (req, res) => {
  const device_id = req.headers['x-device-id'] || req.headers['device_id'] || req.query.device_id || (req.body && req.body.device_id) || 'flap-esp32-cam-001';
  let imgBuffer = null;

  if (Buffer.isBuffer(req.body)) {
    imgBuffer = req.body;
  } else if (req.body && req.body.image_base64) {
    const base64Str = req.body.image_base64.replace(/^data:image\/\w+;base64,/, '');
    imgBuffer = Buffer.from(base64Str, 'base64');
  } else if (typeof req.body === 'string') {
    const base64Str = req.body.replace(/^data:image\/\w+;base64,/, '');
    imgBuffer = Buffer.from(base64Str, 'base64');
  }

  if (!imgBuffer || imgBuffer.length === 0) {
    return res.status(400).json({ status: 'error', message: 'No valid JPEG image buffer or Base64 string received' });
  }

  const timestamp = Date.now();
  latestCameraFrames[device_id] = {
    buffer: imgBuffer,
    timestamp
  };

  // 1. Broadcast Base64 frame to frontend Socket.io clients
  try {
    const io = require('../socket').getIO();
    const base64Url = `data:image/jpeg;base64,${imgBuffer.toString('base64')}`;
    io.emit('new_camera_frame', {
      device_id,
      image_base64: base64Url,
      timestamp
    });
  } catch (wsErr) {
    console.warn('Socket.io camera frame broadcast warning:', wsErr.message);
  }

  // 2. Broadcast raw frame to active HTTP MJPEG stream subscribers
  const subscribers = cameraStreamSubscribers[device_id];
  if (subscribers && subscribers.size > 0) {
    for (const clientRes of subscribers) {
      try {
        clientRes.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${imgBuffer.length}\r\n\r\n`);
        clientRes.write(imgBuffer);
        clientRes.write('\r\n');
      } catch (err) {
        subscribers.delete(clientRes);
      }
    }
  }

  const currentFlash = cameraFlashState[device_id] !== undefined ? cameraFlashState[device_id] : 0;
  res.status(200).json({ status: 'ok', message: 'Frame uploaded and broadcasted successfully', bytes: imgBuffer.length, timestamp, flash: currentFlash, flash_on: currentFlash > 0 });
});

// @route   GET /v1/devices/:device_id/camera/stream
// @desc    Global Cloud MJPEG Video Stream Proxy for any browser client
// @access  Public
router.get('/:device_id/camera/stream', (req, res) => {
  const { device_id } = req.params;

  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'close',
    'Pragma': 'no-cache'
  });

  if (!cameraStreamSubscribers[device_id]) {
    cameraStreamSubscribers[device_id] = new Set();
  }
  cameraStreamSubscribers[device_id].add(res);

  // If a frame already exists, immediately send current frame to fast-start stream
  if (latestCameraFrames[device_id] && latestCameraFrames[device_id].buffer) {
    const buf = latestCameraFrames[device_id].buffer;
    try {
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
      res.write(buf);
      res.write('\r\n');
    } catch (e) {}
  }

  req.on('close', () => {
    if (cameraStreamSubscribers[device_id]) {
      cameraStreamSubscribers[device_id].delete(res);
    }
  });
});

// @route   GET /v1/devices/:device_id/camera/snapshot
// @desc    Get latest camera snapshot JPEG image buffer
// @access  Public
router.get('/:device_id/camera/snapshot', (req, res) => {
  const { device_id } = req.params;
  const frame = latestCameraFrames[device_id];

  if (!frame || !frame.buffer) {
    return res.status(444).json({ status: 'error', message: 'No frame captured yet for device' });
  }

  res.type('image/jpeg').send(frame.buffer);
});

// @route   POST /v1/devices/data
// @route   POST /v1/devices/telemetry
// @route   POST /v1/devices/:device_id/readings
router.post('/data', processTelemetry);
router.post('/telemetry', processTelemetry);
router.post('/:device_id/readings', processTelemetry);


// @route   POST /v1/devices
// @desc    Register a new device & generate its API key
// @access  Private (Dashboard user)
router.post('/', authenticateUser, async (req, res) => {
  const { device_id, device_type, name, location, category, status, ip_address, min_usage, node_id, gateway_id, aliases } = req.body;

  if (!device_id || !device_type || !name) {
    return res.status(400).json({ message: 'Please provide device_id, device_type, and name' });
  }

  try {
    const dtDoc = await DeviceType.findOne({ device_type: device_type.toLowerCase() });
    if (!dtDoc) {
      return res.status(400).json({ message: `Device type '${device_type}' not registered in Schema Registry` });
    }

    const gps = parseGps(req.body);
    if (!gps.ok) return res.status(400).json({ message: gps.error });

    const existingDevice = await Device.findOne({ device_id });
    if (existingDevice) {
      return res.status(400).json({ message: `Device with ID '${device_id}' already registered` });
    }

    // Auto-calculate node_id for weather stations if not specified
    let parsedNodeId = (node_id !== undefined && node_id !== null && node_id !== '') ? Number(node_id) : null;
    if (!parsedNodeId && device_type.toLowerCase() === 'weather_station_v1') {
      const match = device_id.match(/(\d+)/);
      if (match && Number(match[1]) >= 1 && Number(match[1]) <= 255) parsedNodeId = parseInt(match[1], 10);
    }
    if (invalidLoraNodeId(device_type, parsedNodeId)) {
      return res.status(400).json({ message: 'node_id must be 1-255: LoRa sends the node number as one byte (e.g. 1003 arrives as 235)' });
    }

    // Build standard aliases so incoming LoRa gateway packets will match
    const aliasList = Array.isArray(aliases) ? [...aliases] : [];
    if (!aliasList.includes(device_id)) aliasList.push(device_id);
    if (parsedNodeId) {
      // For 4-digit production node IDs (1001+) skip legacy 3-digit padded aliases
      const standardAliases = [
        `flap-aws-${parsedNodeId}`,
        `node-${parsedNodeId}`
      ];
      // Only add legacy format for old-style small node IDs (< 1000)
      if (parsedNodeId < 1000) {
        const padded = String(parsedNodeId).padStart(3, '0');
        standardAliases.push(`flap-flap-aws-${padded}-node`, `flap-aws-${padded}`);
      }
      standardAliases.forEach(a => {
        if (!aliasList.includes(a)) aliasList.push(a);
      });
    }

    const keyPrefix = (device_type && device_type.toLowerCase() === 'weather_station_v1') ? 'flap_prod_' : 'flap_dev_';
    const rawApiKey = keyPrefix + crypto.randomBytes(24).toString('hex');
    const api_key_hash = hashKey(rawApiKey);

    const device = await Device.create({
      device_id,
      org_id: req.org_id,
      device_type: device_type.toLowerCase(),
      name,
      location: location || '',
      node_id: parsedNodeId,
      aliases: aliasList,
      category: category || 'Physical',
      status: status === 'Active' ? 'online' : (status ? status.toLowerCase() : 'offline'),
      activation_status: 'active',
      ip_address: ip_address || '',
      min_usage: min_usage || '',
      gateway_id: gateway_id || '',
      latitude: gps.latitude ?? null,
      longitude: gps.longitude ?? null,
      api_key_hash,
    });

    res.status(201).json({
      message: 'Device registered successfully',
      device: {
        id: device._id,
        device_id: device.device_id,
        device_type: device.device_type,
        name: device.name,
        location: device.location,
        node_id: device.node_id,
        aliases: device.aliases,
        category: device.category,
        status: device.status,
        latitude: device.latitude,
        longitude: device.longitude,
      },
      apiKey: rawApiKey,
    });
  } catch (error) {
    console.error('Device registration error:', error);
    res.status(500).json({ message: 'Server error registering device' });
  }
});

// ─── Discovered devices ──────────────────────────────────────────────────────
// Devices that sent data but are not registered. An admin adds (claims) them,
// either as a new device or by attaching them to an existing one.

// @route   GET /v1/devices/discovered        (?status=ignored|all)
router.get('/discovered', authenticateUser, async (req, res) => {
  try {
    const filter = { org_id: req.org_id };
    if (req.query.status !== 'all') filter.status = req.query.status === 'ignored' ? 'ignored' : 'new';
    const nodes = await DiscoveredNode.find(filter).sort({ last_seen: -1 }).limit(200).lean();
    res.json(nodes);
  } catch (error) {
    console.error('List discovered devices error:', error);
    res.status(500).json({ message: 'Server error fetching discovered devices' });
  }
});

// @route   POST /v1/devices/discovered/:id/claim
// @body    { mode: 'new', device_id, device_type, name, location, latitude, longitude }
//       or { mode: 'attach', target_device_id, latitude?, longitude? }
router.post('/discovered/:id/claim', authenticateUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Discovered device not found' });
    const node = await DiscoveredNode.findOne({ _id: req.params.id, org_id: req.org_id });
    if (!node) return res.status(404).json({ message: 'Discovered device not found' });

    const gps = parseGps(req.body);
    if (!gps.ok) return res.status(400).json({ message: gps.error });

    // Identifiers the gateway will keep sending for this node.
    const newAliases = [node.reported_device_id];
    if (node.origin_node) newAliases.push(`node-${node.origin_node}`);

    let device;
    let rawApiKey = null;
    const attach = req.body.mode === 'attach';
    if (attach) {
      device = await Device.findOne({ device_id: req.body.target_device_id, org_id: req.org_id });
      if (!device) return res.status(404).json({ message: 'Target device not found' });
      device.aliases = [...new Set([...(device.aliases || []), ...newAliases])];
      if ('latitude' in gps) device.latitude = gps.latitude;
      if ('longitude' in gps) device.longitude = gps.longitude;
      await device.save();
    } else {
      const deviceType = String(req.body.device_type || node.device_type_guess || '').toLowerCase();
      const deviceId = String(req.body.device_id || node.reported_device_id).trim();
      const name = String(req.body.name || '').trim();
      if (!deviceType || !name) return res.status(400).json({ message: 'Please provide a name and device type' });
      if (!(await DeviceType.findOne({ device_type: deviceType }))) {
        return res.status(400).json({ message: `Device type '${deviceType}' not registered in Schema Registry` });
      }
      if (await Device.findOne({ device_id: deviceId })) {
        return res.status(400).json({ message: `Device with ID '${deviceId}' already registered; attach to it instead` });
      }
      rawApiKey = 'flap_dev_' + crypto.randomBytes(24).toString('hex');
      device = await Device.create({
        device_id: deviceId,
        org_id: req.org_id,
        device_type: deviceType,
        name,
        location: req.body.location || '',
        node_id: node.origin_node || null,
        aliases: [...new Set([deviceId, ...newAliases])],
        category: 'Physical',
        status: 'online',
        last_seen: node.last_seen,
        activation_status: 'active',
        latitude: gps.latitude ?? null,
        longitude: gps.longitude ?? null,
        heard_by: node.heard_by || [],
        api_key_hash: hashKey(rawApiKey),
      });
    }

    // Move the readings received while the device was unregistered.
    const pending = await PendingReading.find({ discovered_id: node._id }).sort({ timestamp: 1 }).lean();
    if (pending.length) {
      await Reading.insertMany(pending.map((p) => ({
        timestamp: p.timestamp,
        device_id: device.device_id,
        org_id: device.org_id,
        device_type: device.device_type,
        payload: p.payload,
      })));
    }
    await PendingReading.deleteMany({ discovered_id: node._id });
    await DiscoveredNode.deleteOne({ _id: node._id });

    console.log(`[DISCOVERED DEVICE CLAIMED]: ${node.reported_device_id} -> ${device.device_id} (${attach ? 'attached' : 'new'}, ${pending.length} readings moved)`);
    const out = device.toObject();
    delete out.api_key_hash;
    res.status(201).json({ message: 'Device added', device: out, moved_readings: pending.length, ...(rawApiKey ? { apiKey: rawApiKey } : {}) });
  } catch (error) {
    console.error('Claim discovered device error:', error);
    res.status(500).json({ message: 'Server error adding discovered device' });
  }
});

// @route   PATCH /v1/devices/discovered/:id   { status: 'ignored' | 'new' }
router.patch('/discovered/:id', authenticateUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Discovered device not found' });
    const status = req.body.status === 'new' ? 'new' : 'ignored';
    const node = await DiscoveredNode.findOneAndUpdate({ _id: req.params.id, org_id: req.org_id }, { $set: { status } }, { new: true });
    if (!node) return res.status(404).json({ message: 'Discovered device not found' });
    res.json(node);
  } catch (error) {
    console.error('Update discovered device error:', error);
    res.status(500).json({ message: 'Server error updating discovered device' });
  }
});

// @route   DELETE /v1/devices/discovered/:id
router.delete('/discovered/:id', authenticateUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Discovered device not found' });
    const node = await DiscoveredNode.findOneAndDelete({ _id: req.params.id, org_id: req.org_id });
    if (!node) return res.status(404).json({ message: 'Discovered device not found' });
    await PendingReading.deleteMany({ discovered_id: node._id });
    res.json({ message: 'Discovered device removed' });
  } catch (error) {
    console.error('Delete discovered device error:', error);
    res.status(500).json({ message: 'Server error removing discovered device' });
  }
});

// @route   GET /v1/devices
// @desc    Get all devices scoped to current organization
// @access  Private (Dashboard user)
router.get('/', authenticateUser, async (req, res) => {
  try {
    const devices = await Device.find({ org_id: req.org_id }).select('-api_key_hash');
    res.json(devices);
  } catch (error) {
    console.error('List devices error:', error);
    res.status(500).json({ message: 'Server error fetching devices' });
  }
});

// @route   GET /v1/devices/:device_id/readings/latest
// @desc    Get the latest telemetry reading for a device
// @access  Private (Dashboard user)
router.get('/:device_id/readings/latest', authenticateUser, async (req, res) => {
  try {
    const device = await Device.findOne({ device_id: req.params.device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const latestReading = await Reading.findOne({
      device_id: req.params.device_id,
      org_id: req.org_id,
    }).sort({ timestamp: -1 });

    res.json(latestReading || { message: 'No telemetry data recorded yet' });
  } catch (error) {
    console.error('Get latest reading error:', error);
    res.status(500).json({ message: 'Server error fetching telemetry' });
  }
});

// @route   GET /v1/devices/:device_id/readings
// @desc    Get historical range of telemetry readings
// @access  Private (Dashboard user)
router.get('/:device_id/readings', authenticateUser, async (req, res) => {
  const { from, to, limit } = req.query;
  const queryLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 5000);

  try {
    const device = await Device.findOne({ device_id: req.params.device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const filter = {
      device_id: req.params.device_id,
      org_id: req.org_id,
    };

    if (from || to) {
      filter.timestamp = {};
      if (from) filter.timestamp.$gte = new Date(from);
      if (to) filter.timestamp.$lte = new Date(to);
    }

    const readings = await Reading.find(filter)
      .sort({ timestamp: -1 })
      .limit(queryLimit);

    res.json(readings);
  } catch (error) {
    console.error('Get readings history error:', error);
    res.status(500).json({ message: 'Server error fetching telemetry logs' });
  }
});

// @route   GET /v1/devices/:device_id
// @desc    Get detailed device details
// @access  Private (Dashboard user)
router.get('/:device_id', authenticateUserOrKeyScope('read:devices'), async (req, res) => {
  try {
    const device = await Device.findOne({
      device_id: req.params.device_id,
      org_id: req.org_id,
    }).select('-api_key_hash');

    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    res.json(device);
  } catch (error) {
    console.error('Get device error:', error);
    res.status(500).json({ message: 'Server error fetching device details' });
  }
});

// @route   PUT /v1/devices/:device_id
// @desc    Update device settings from dashboard
// @access  Private (Dashboard user)
router.put('/:device_id', authenticateUser, async (req, res) => {
  try {
    const { name, location, category, status, ip_address, min_usage, node_id, aliases } = req.body;
    const device = await Device.findOne({ device_id: req.params.device_id, org_id: req.org_id });

    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const gps = parseGps(req.body);
    if (!gps.ok) return res.status(400).json({ message: gps.error });
    if ('latitude' in gps) device.latitude = gps.latitude;
    if ('longitude' in gps) device.longitude = gps.longitude;

    if (node_id !== undefined && node_id !== null && node_id !== '' && Number(node_id) !== device.node_id &&
        invalidLoraNodeId(device.device_type, Number(node_id))) {
      return res.status(400).json({ message: 'node_id must be 1-255: LoRa sends the node number as one byte (e.g. 1003 arrives as 235)' });
    }

    if (name !== undefined) device.name = name;
    if (location !== undefined) device.location = location;
    if (category !== undefined) device.category = category;
    if (status !== undefined) device.status = status.toLowerCase() === 'active' ? 'online' : status.toLowerCase();
    if (ip_address !== undefined) device.ip_address = ip_address;
    if (min_usage !== undefined) device.min_usage = min_usage;
    if (node_id !== undefined && node_id !== null && node_id !== '') {
      device.node_id = Number(node_id);
      const nid = device.node_id;
      const standardAliases = [`flap-aws-${nid}`, `node-${nid}`];
      // Keep legacy 3-digit padded format only for small (pre-production) node IDs
      if (nid < 1000) {
        const padded = String(nid).padStart(3, '0');
        standardAliases.push(`flap-flap-aws-${padded}-node`, `flap-aws-${padded}`);
      }
      if (!Array.isArray(device.aliases)) device.aliases = [];
      standardAliases.forEach(a => {
        if (!device.aliases.includes(a)) device.aliases.push(a);
      });
    }
    if (Array.isArray(aliases)) device.aliases = aliases;

    await device.save();
    res.json({ message: 'Device updated successfully', device });
  } catch (error) {
    console.error('Update device error:', error);
    res.status(500).json({ message: 'Server error updating device' });
  }
});

// @route   DELETE /v1/devices/:device_id
// @desc    Delete a device
// @access  Private (Dashboard user)
router.delete('/:device_id', authenticateUser, async (req, res) => {
  try {
    const device = await Device.findOneAndDelete({ device_id: req.params.device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }
    res.json({ message: 'Device deleted successfully', device_id: req.params.device_id });
  } catch (error) {
    console.error('Delete device error:', error);
    res.status(500).json({ message: 'Server error deleting device' });
  }
});

// @route   PATCH /v1/devices/:device_id/activate
// @desc    Activate or suspend device
// @access  Private (Dashboard user)
router.patch('/:device_id/activate', authenticateUser, async (req, res) => {
  try {
    const device = await Device.findOne({ device_id: req.params.device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    device.activation_status = (device.activation_status === 'active') ? 'suspended' : 'active';
    await device.save();

    res.json({ 
      message: `Device status changed to ${device.activation_status}`, 
      activation_status: device.activation_status 
    });
  } catch (error) {
    console.error('Toggle activation error:', error);
    res.status(500).json({ message: 'Server error changing device activation status' });
  }
});

// @route   GET /v1/devices/stations/all
// @desc    Get all registered weather stations with their node IDs and locations
// @access  Public / Authenticated
router.get('/stations/all', authenticateUser, async (req, res) => {
  try {
    const stations = await Device.find({
      org_id: req.org_id,
      $or: [
        { device_type: 'weather_station_v1' },
        { node_id: { $ne: null } }
      ]
    }).select('device_id name location node_id status last_seen aliases latitude longitude heard_by');

    res.json(stations);
  } catch (error) {
    console.error('Get stations error:', error);
    res.status(500).json({ message: 'Failed to fetch weather stations' });
  }
});



// @route   POST /v1/devices/:device_id/commands
// @desc    Trigger actuator command (MQTT disabled on shared hosting)
// @access  Private (Dashboard user)
router.post('/:device_id/commands', authenticateUser, async (req, res) => {
  const { device_id } = req.params;
  const { command, payload } = req.body;

  if (!command) {
    return res.status(400).json({ message: 'Please provide actuator command name' });
  }

  try {
    // 1. Verify device exists and belongs to org
    const device = await Device.findOne({ device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    // 2. Validate if command exists in registry
    const schemaDoc = await DeviceType.findOne({ device_type: device.device_type });
    if (!schemaDoc || !schemaDoc.commands.includes(command)) {
      return res.status(400).json({ message: `Command '${command}' not supported by schema registry for ${device.device_type}` });
    }

    // 3. MQTT is disabled on shared hosting — return informative message
    // To re-enable: uncomment mqttIngestion import at top and use publishMessage here
    return res.status(503).json({
      message: 'MQTT command delivery is not available on this server. Devices use HTTP polling for commands.',
      command,
      device_id,
    });
  } catch (error) {
    console.error('Actuator command error:', error);
    res.status(500).json({ message: 'Server error transmitting command' });
  }
});

// @route   GET /v1/devices/:device_id/export
// @desc    Export telemetry logs in JSON or CSV
// @access  Private (Dashboard user)
router.get('/:device_id/export', authenticateUser, async (req, res) => {
  const { format } = req.query;

  try {
    const device = await Device.findOne({ device_id: req.params.device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const readings = await Reading.find({
      device_id: req.params.device_id,
      org_id: req.org_id,
    }).sort({ timestamp: -1 });

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=telemetry-${device.device_id}.csv`);

      // Build simple CSV structure
      let csvContent = 'Timestamp,DeviceID,DeviceType';
      // extract keys
      const schemaDoc = await DeviceType.findOne({ device_type: device.device_type });
      const fieldNames = schemaDoc ? Array.from(schemaDoc.fields.keys()) : [];

      fieldNames.forEach(f => { csvContent += `,${csvCell(f)}`; });
      csvContent += '\n';

      readings.forEach(r => {
        let row = `${r.timestamp.toISOString()},${r.device_id},${r.device_type}`;
        fieldNames.forEach(f => {
          row += `,${csvCell(r.payload ? r.payload[f] : undefined)}`;
        });
        csvContent += row + '\n';
      });

      return res.send(csvContent);
    }

    // Default JSON
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=telemetry-${device.device_id}.json`);
    res.json(readings);
  } catch (error) {
    console.error('Export telemetry error:', error);
    res.status(500).json({ message: 'Server error exporting data' });
  }
});

  // In-memory fallback log store if MongoDB is offline
  const inMemoryTapLogs = [];

  // @route   POST /tap
  // @desc    Process RFID/NFC card tap event, save locally on laptop, & forward to servers
  // @access  Public
  router.post('/tap', async (req, res) => {
    // Phone used as a Flap card: the reader sends its signed challenge answer instead of a UID
    const phoneAuth = req.body.phone_auth ? cleanPhoneAuth(req.body.phone_auth) : null;
    if (req.body.phone_auth && !phoneAuth) {
      return res.status(400).json({ status: 'error', message: 'Malformed phone_auth' });
    }
    const rawUid = phoneAuth ? `PHONE:${phoneAuth.pid}` : (req.body.uid || req.body.tag_uid);

    if (!rawUid) {
      return res.status(400).json({ status: 'error', message: 'Missing tag UID' });
    }

    if (!req.body.device_id) {
      return res.status(400).json({ status: 'error', message: 'Missing device_id in request payload' });
    }

    try {
      const deviceDoc = await Device.findOne({ device_id: req.body.device_id });
      
      // 1. Check if device exists in registry
      if (!deviceDoc) {
        console.warn(`[SECURITY] Blocked tap from unregistered device: ${req.body.device_id}`);
        return res.status(401).json({ status: 'error', message: 'Unauthorized: Device is not registered in the system' });
      }

      // 2. Validate API Key (prevent spoofing)
      if (!req.body.api_key || hashKey(req.body.api_key) !== deviceDoc.api_key_hash) {
        console.warn(`[SECURITY] Blocked tap from device ${req.body.device_id}: Invalid API Key`);
        return res.status(401).json({ status: 'error', message: 'Unauthorized: Invalid API Key' });
      }

      // 3. Check activation status
      if (deviceDoc.activation_status !== 'active') {
        console.warn(`[HTTP] Blocked tap from pending device ${req.body.device_id}`);
        return res.status(403).json({ status: 'error', message: 'Device is registered but pending activation' });
      }
    } catch (err) {
       console.error("Error verifying device activation:", err);
       return res.status(500).json({ status: 'error', message: 'Internal server error during device validation' });
    }

    const uidStr = String(rawUid).toUpperCase();
    const tapPayload = {
      device_id: req.body.device_id,
      api_key: req.body.api_key,
      business_id: req.body.business_id,
      flapid: req.body.flapid,
      uid: uidStr,
      tag_uid: uidStr,
      tag_type: phoneAuth ? 'PHONE' : (req.body.tag_type || 'MIFARE'),
      type: req.body.type || 'checkin',
      timestamp: new Date(),
      // Forwarded (edge mode) so the Flap server can check the phone too; never stored
      ...(phoneAuth ? { phone_auth: phoneAuth } : {}),
    };

    console.log('[FLAPMAIN LOCAL TAP INGESTED]:', { ...tapPayload, api_key: tapPayload.api_key ? '***' : '' });

    // Keep the raw device key only when an edge node must pass it through to the
    // legacy VPS (no dedicated FLAP_SERVER_API_KEY). Otherwise don't store secrets.
    const needsKeyPassthrough = (process.env.NODE_ROLE || 'cloud') === 'edge' && !process.env.FLAP_SERVER_API_KEY;

    // 1. SAVE TAP RECORD LOCALLY ON LOCAL SYSTEM FIRST
    let savedRecord = null;
    try {
      savedRecord = await TapLog.create({
        uid: uidStr,
        api_key: needsKeyPassthrough ? (tapPayload.api_key || '') : '',
        tag_type: tapPayload.tag_type,
        type: tapPayload.type,
        flapid: tapPayload.flapid,
        device_id: tapPayload.device_id,
        business_id: tapPayload.business_id,
        timestamp: tapPayload.timestamp,
      });
      console.log('[SAVED TAP TO LOCAL DB]:', savedRecord._id);
    } catch (dbErr) {
      console.warn('[LOCAL DB SAVE FALLBACK TO MEMORY]:', dbErr.message);
      savedRecord = { _id: Date.now().toString(), ...tapPayload, api_key: undefined };
      inMemoryTapLogs.unshift(savedRecord);
      if (inMemoryTapLogs.length > 500) inMemoryTapLogs.length = 500;
    }

    // 2. SAVE TO DEVICE TELEMETRY READINGS (for Dashboard UI) & UPDATE LAST SEEN
    try {
      const deviceDoc = await Device.findOne({ device_id: tapPayload.device_id });
      if (deviceDoc) {
        await Reading.create({
          timestamp: tapPayload.timestamp,
          device_id: deviceDoc.device_id,
          org_id: deviceDoc.org_id,
          device_type: deviceDoc.device_type,
          payload: {
            tag_uid: uidStr,
            tag_type: tapPayload.tag_type,
            type: tapPayload.type,
          },
        });
        await Device.updateOne(
          { device_id: deviceDoc.device_id },
          { $set: { status: 'online', last_seen: tapPayload.timestamp } }
        );
        console.log(`[DEVICE DASHBOARD TELEMETRY UPDATED FOR ${deviceDoc.device_id}]`);
      }
    } catch (telemetryErr) {
      console.warn('[DEVICE TELEMETRY SAVE ERROR]:', telemetryErr.message);
    }


    // Cardholder lookup via the Flap Card API runs in parallel with forwarding,
    // so the reader's HTTP timeout is not the sum of both. Flap's access check comes first:
    // it also identifies the card, and for a reader a business owns it decides grant / deny.
    const lookupPromise = (async () => {
      const access = await accessCheck({ deviceId: tapPayload.device_id, uid: uidStr, phoneAuth });
      if (access) return { ...access.lookup, access };
      return phoneAuth ? lookupPhoneHolder(phoneAuth) : lookupCardHolder(uidStr);
    })();

    // Target 1: Local Device API (only used in edge/local mode)
    const localTargetUrl = process.env.TAP_DEVICE_TARGET_URL || '';
    // Target 2: Main Flap Company Backend Server (VPS)
    let mainServerUrl = process.env.FLAP_SERVER_URL || 'https://flap.esainnovation.com/api/device/tap';
    if (mainServerUrl.startsWith('http://flap.esainnovation.com')) {
      mainServerUrl = mainServerUrl.replace('http://flap.esainnovation.com', 'https://flap.esainnovation.com');
    }
    if (mainServerUrl.endsWith('/api/tap')) {
      mainServerUrl = mainServerUrl.replace(/\/api\/tap$/, '/api/device/tap');
    }



    let localForwarded = false;
    let localResponse = null;
    let localError = null;

    let mainForwarded = false;
    let mainResponse = null;
    let mainError = null;

    // 2. Forward to Local Device Server (only if URL is configured)
    if (localTargetUrl) {
      try {
        const ctrl1 = new AbortController();
        const t1 = setTimeout(() => ctrl1.abort(), 3000);
        const r1 = await fetch(localTargetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tapPayload),
          signal: ctrl1.signal,
        });
        clearTimeout(t1);
        localResponse = await r1.json().catch(() => null);
        if (r1.ok) localForwarded = true;
      } catch (err) {
        localError = err.message;
      }
    }

    // 3. Forward to Main Flap Company Server (Only if Edge)
    const nodeRole = process.env.NODE_ROLE || 'cloud';
    
    if (nodeRole === 'cloud') {
      // If we are already on the Cloud VPS, we don't need to forward to ourselves!
      mainForwarded = true;
      mainResponse = { status: 'success', message: 'Tap processed directly on Cloud VPS' };
    } else {
      try {
        const ctrl2 = new AbortController();
        const t2 = setTimeout(() => ctrl2.abort(), 4000);
        
        // Translate payload to match legacy VPS expectations, 
        // but use a configurable secure API key for enterprise S2S communication.
        const legacyPayload = {
          ...tapPayload,
          tag_uid: tapPayload.uid,
          // Use a dedicated forwarding key if configured, otherwise pass-through the device's key
          api_key: process.env.FLAP_SERVER_API_KEY || tapPayload.api_key
        };

        const r2 = await fetch(mainServerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(legacyPayload),
          signal: ctrl2.signal,
        });
        clearTimeout(t2);
        mainResponse = await r2.json().catch(() => null);
        if (r2.ok) mainForwarded = true;
      } catch (err) {
        mainError = err.message;
      }
    }

    const lookup = await lookupPromise;
    console.log(`[CARD LOOKUP] ${uidStr}: ${lookup.status}${lookup.holder ? ` (${lookup.holder.name || lookup.holder.flapid})` : ''} - ${lookup.message}`);

    // 4. UPDATE SAVED LOCAL TAP RECORD WITH FORWARDING STATUS
    if (savedRecord) {
      savedRecord.holder = lookup.holder;
      savedRecord.lookupStatus = lookup.status;
      savedRecord.lookupMessage = lookup.message;
    }
    try {
      if (savedRecord && savedRecord._id && typeof savedRecord.save === 'function') {
        savedRecord.forwardedLocal = localForwarded;
        savedRecord.forwardedMain = mainForwarded;
        // Store the true VPS response in the database so the System Monitor displays the real result
        savedRecord.targetResponse = mainResponse || localResponse;
        await savedRecord.save();
      }
    } catch (updErr) {
      console.warn('Could not update saved tap record status:', updErr.message);
    }

    // 5. EMIT REAL-TIME WEBSOCKET EVENT TO DASHBOARD
    try {
      const io = require('../socket').getIO();
      io.emit('new_tap', publicTap(savedRecord || tapPayload));
    } catch (wsErr) {
      console.warn('Could not emit Socket.io event:', wsErr.message);
    }

    // Prioritize VPS response (mainResponse) over localResponse for the final display
    const finalResponse = mainResponse || localResponse || {};

    const lookupHolder = lookup.holder;
    let scalePromptShown = false;
    const userName = (lookupHolder && (lookupHolder.name || lookupHolder.flapid)) ||
                     (finalResponse.holder && (finalResponse.holder.name || finalResponse.holder.username || finalResponse.holder.primaryFlapid)) ||
                     (finalResponse.data && (finalResponse.data.name || finalResponse.data.username || finalResponse.data.flapid)) ||
                     (finalResponse.user && finalResponse.user.name) ||
                     'Card User';

    // Store active tap session for height & weight scale session correlation
    activeTapSession = {
      uid: uidStr,
      flapid: req.body.flapid || (lookupHolder && lookupHolder.flapid) || finalResponse.flapid || (finalResponse.holder && finalResponse.holder.primaryFlapid) || (finalResponse.data && finalResponse.data.flapid) || 'FLAP-CARD-USER',
      userInfo: lookupHolder || finalResponse.holder || finalResponse.data || finalResponse.user || { name: userName },
      timestamp: Date.now()
    };

    // Check if card reader is part of a Fusion Group (e.g. paired with a weight scale or height sensor)
    try {
      const fusionGroup = await FusionGroup.findOne({ device_ids: req.body.device_id });
      if (fusionGroup) {
        activeTapSession.group_id = fusionGroup._id.toString();
        activeTapSession.group_name = fusionGroup.name;

        activeFusionSessions[fusionGroup._id.toString()] = activeTapSession;

        // Check if Fusion Group has a scale or weighing machine device
        const pairedScale = await Device.findOne({
          device_id: { $in: fusionGroup.device_ids },
          $or: [
            { device_type: /scale/i },
            { device_type: /weight/i },
            { device_type: /height/i },
            { device_type: /weighing/i }
          ]
        });

        if (pairedScale) {
          finalResponse.display = {
            line1: userName.substring(0, 21),
            line2: 'Step on scale!',
            line3: 'Awaiting weight...',
          };
          scalePromptShown = true;
          console.log(`[SENSOR FUSION WORKSTATION]: Card tap on ${req.body.device_id} matched Fusion Group '${fusionGroup.name}' paired with scale '${pairedScale.device_id}'. OLED prompt: Step on scale!`);
        }

        // Broadcast real-time sensor fusion event to dashboard
        try {
          const io = require('../socket').getIO();
          io.emit('sensor_fusion_tap', {
            group_id: fusionGroup._id.toString(),
            group_name: fusionGroup.name,
            device_id: req.body.device_id,
            uid: uidStr,
            user: { name: userName, flapid: activeTapSession.flapid },
            timestamp: new Date()
          });
        } catch (wsErr) {
          console.warn('Could not emit Socket.io fusion event:', wsErr.message);
        }
      }
    } catch (fgErr) {
      console.warn('Error checking Fusion Group for tap:', fgErr.message);
    }

    console.log('[ACTIVE TAP SESSION RECORDED FOR SCALE CORRELATION]:', activeTapSession);

    let readerResult = readerResultFromLookup(lookup, uidStr, mainForwarded);

    // Business reader (added in Flap): Flap's decision wins, and a granted tap opens the paired lock
    const access = lookup.access;
    if (access && access.linked && access.result) {
      readerResult = {
        // denied keeps the more specific reader status (lost / defective / unknown) when there is one
        status: access.result === 'granted' ? 'success'
          : (['lost', 'defective', 'unknown'].includes(readerResult?.status) ? readerResult.status : 'denied'),
        display: access.display || readerResult?.display || { line1: access.result === 'granted' ? 'Welcome' : 'Access denied', line2: '', line3: '' },
      };
      if (access.result === 'granted' && access.unlock) {
        try {
          const { queueLockCommand, LOCK_TYPE } = require('./locks');
          const reader = await Device.findOne({ device_id: tapPayload.device_id }).select('org_id').lean();
          const lock = reader && await Device.findOne({ device_id: access.unlock.device_id, org_id: reader.org_id, device_type: LOCK_TYPE });
          if (lock && lock.activation_status === 'active') {
            const who = (lookup.holder && (lookup.holder.name || lookup.holder.flapid)) || uidStr;
            await queueLockCommand(req, lock, { action: 'unlock', seconds: access.unlock.duration_s, by: `${who} · card ${tapPayload.device_id}`.slice(0, 100), source: 'card' });
            console.log(`[ACCESS] ${tapPayload.device_id}: granted ${who} -> unlock ${lock.device_id} for ${access.unlock.duration_s}s`);
          } else {
            console.warn(`[ACCESS] ${tapPayload.device_id}: lock ${access.unlock.device_id} not found / not active in this org`);
          }
        } catch (lockErr) {
          console.error('[ACCESS] Could not queue the unlock:', lockErr.message);
        }
      }
    }
    // A scale prompt wins for normal cards; lost/defective cards always show their warning.
    if (readerResult && (!scalePromptShown || ['lost', 'defective'].includes(readerResult.status))) {
      finalResponse.display = readerResult.display;
    }

    // Cardholder photo for colour readers (flap_cardreader_tft 1.3.0+): shrunk to 64x64 and
    // fetched by the reader from /v1/readers/photo. Waits at most 1.5 s; OLED readers ignore it.
    let photoId = null;
    if (lookupHolder && lookupHolder.photo && tapPayload.device_id) {
      photoId = await photoForTap(lookupHolder.photo, String(tapPayload.device_id)).catch(() => null);
    }

    res.status(200).json({
      status: (readerResult && readerResult.status) || finalResponse.status || 'success',
      ...(photoId ? { photo_id: photoId } : {}),
      message: finalResponse.message || (mainForwarded ? 'Tap event saved on local system & forwarded' : 'Tap event saved locally and queued for offline sync'),
      // Cardholder info as returned by flap.esainnovation.com, for the reader to print.
      user: cardUserForReader(lookupHolder || finalResponse.holder || finalResponse.data || finalResponse.user),
      display: finalResponse.display || {
        line1: 'Flap System',
        line2: uidStr.substring(0, 21),
        line3: mainForwarded ? 'Saved on Local System' : 'Saved Offline (Queued)',
      },
    });
  });

  // Map a Flap Card API lookup to the reader's status + 3 OLED lines (21 chars each).
  // Status values match flap_cardreader.ino showResult(): success | lost | defective | unknown | denied.
  // 'unverified' returns null so the legacy VPS response is used instead.
  function readerResultFromLookup(lookup, uid, forwarded) {
    const cut = (v) => String(v || '').slice(0, 21);
    const h = lookup.holder || {};
    switch (lookup.status) {
      case 'ok':
        return { status: 'success', display: { line1: cut(h.name || h.flapid), line2: cut(h.flapid), line3: forwarded ? 'Check-in saved' : 'Saved offline' } };
      case 'lost':
        if (lookup.phone) return { status: 'lost', display: { line1: cut(h.name || uid), line2: 'Phone switched off', line3: 'Use your Flap card' } };
        return { status: 'lost', display: { line1: cut(h.name || uid), line2: 'Reported lost', line3: 'Contact the owner' } };
      case 'denied':
        // Phone tap with a bad signature or one that was already used: never grant access
        return { status: 'denied', display: { line1: 'Phone not verified', line2: cut(lookup.message), line3: 'Tap again' } };
      case 'defective':
        return { status: 'defective', display: { line1: 'Defective card', line2: cut(uid), line3: 'Contact Flap' } };
      case 'unknown':
        return {
          status: 'unknown',
          display: { line1: cut(uid), line2: /not linked/i.test(lookup.message) ? 'Not activated yet' : 'Not registered', line3: 'Activate in Flap app' },
        };
      default:
        return null;
    }
  }

  // Flatten the VPS cardholder object into a small, safe set of printable fields
  // (primitives only, secrets dropped, bounded size for the ESP8266's JSON buffer).
  function cardUserForReader(holder) {
    if (!holder || typeof holder !== 'object') return null;
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(holder)) {
      if (count >= 15) break;
      if (/key|token|password|secret|hash|^_|^__v$/i.test(key)) continue;
      if (value === null || value === undefined || typeof value === 'object') continue;
      out[key] = typeof value === 'string' ? value.slice(0, 64) : value;
      count++;
    }
    return count ? out : null;
  }

  // @route   GET /tap/logs
  // @desc    Get all tap records saved locally on this local system
  // @access  Public
  router.get('/tap/logs', authenticateUser, async (req, res) => {
    try {
      const orgDeviceIds = await Device.find({ org_id: req.org_id }).distinct('device_id');
      const dbLogs = await TapLog.find({ device_id: { $in: orgDeviceIds } }).sort({ timestamp: -1 }).limit(20);
      res.json({
        source: 'MongoDB',
        count: dbLogs.length,
        logs: dbLogs,
      });
    } catch (err) {
      res.json({
        source: 'InMemory',
        count: inMemoryTapLogs.length,
        logs: inMemoryTapLogs,
      });
    }
  });



// @route   POST /tags/lookup
// @route   POST /lookup
// @desc    Lookup tag UID details
// @access  Public
router.post(['/tags/lookup', '/lookup'], (req, res) => {
  const { uid, flapid, type } = req.body;
  res.json({
    status: 'success',
    valid: true,
    uid: uid ? String(uid).toUpperCase() : 'UNKNOWN',
    flapid: flapid || 'bikalpa',
    type: type || 'card',
    accessGranted: true,
    timestamp: new Date(),
  });
});

// @route   POST /api/v1/devices/:device_id/trigger
// @route   POST /api/v1/devices/trigger
// @desc    Initiate scale measurement session for device & register optional external webhook callback
// @access  Public / Authenticated
router.post(['/trigger', '/:device_id/trigger'], authenticateUserOrApiKey, async (req, res) => {
  const device_id = req.params.device_id || req.body.device_id;
  const { external_user_id, user_name, callback_url, notes } = req.body;

  if (!device_id) {
    return res.status(400).json({ status: 'error', message: 'Missing device_id in request' });
  }

  try {
    const device = await Device.findOne({ device_id, org_id: req.org_id });
    if (!device) {
      return res.status(404).json({ status: 'error', message: `Device '${device_id}' not found in system registry` });
    }

    const requestedCallback = callback_url || req.body.webhook_url || null;
    if (requestedCallback) {
      const reason = await checkOutboundUrl(requestedCallback);
      if (reason) {
        return res.status(400).json({ status: 'error', message: `callback_url rejected: ${reason}` });
      }
    }

    const sessionId = 'trig_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const sessionObj = {
      session_id: sessionId,
      device_id,
      external_user_id: external_user_id || req.body.user_id || 'EXTERNAL_USER',
      user_name: user_name || req.body.name || external_user_id || 'External User',
      callback_url: requestedCallback,
      notes: notes || '',
      timestamp: Date.now(),
      status: 'initiated'
    };

    activeTriggerSessions[device_id] = sessionObj;

    console.log(`[DEVICE TRIGGER INITIATED]: Device '${device_id}' ready for measurement for user '${sessionObj.external_user_id}'. Callback: ${sessionObj.callback_url || 'None'}`);

    // Emit Socket.io event to notify hardware and dashboards
    try {
      const io = require('../socket').getIO();
      io.emit('device_trigger_initiated', sessionObj);
    } catch (wsErr) {
      console.warn('Could not emit device_trigger_initiated event:', wsErr.message);
    }

    res.status(200).json({
      status: 'success',
      session_id: sessionId,
      device_id,
      external_user_id: sessionObj.external_user_id,
      user_name: sessionObj.user_name,
      message: 'Scale measurement session initiated. Device ready to capture height & weight.',
      callback_url: sessionObj.callback_url,
      display: {
        line1: 'Device Ready!',
        line2: 'Step on scale',
        line3: sessionObj.user_name.substring(0, 21)
      }
    });
  } catch (err) {
    console.error('Error initiating device trigger:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error initiating scale measurement' });
  }
});

// @route   GET /api/v1/devices/:device_id/trigger-status
// @desc    Poll trigger status for scale hardware or external integrations
// @access  Public
router.get(['/:device_id/trigger-status', '/trigger-status'], authenticateUserOrApiKey, (req, res) => {
  const device_id = req.params.device_id || req.query.device_id;
  const session = activeTriggerSessions[device_id];

  if (session && (Date.now() - session.timestamp < 300000)) {
    return res.json({
      active: true,
      status: session.status,
      session_id: session.session_id,
      device_id: session.device_id,
      external_user_id: session.external_user_id,
      user_name: session.user_name,
      callback_url: session.callback_url,
      lastReading: session.lastReading || null
    });
  }

  res.json({ active: false, status: 'idle', device_id });
});

// @route   GET /logs/system
// @desc    Get aggregated system activity logs across all devices, taps, telemetry & schemas
// @access  Public / Authenticated
router.get('/logs/system', authenticateUser, async (req, res) => {
  const { limit, event_type, device_id, search } = req.query;
  const maxLogs = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);

  try {
    const devices = await Device.find({ org_id: req.org_id }).select('device_id name device_type status last_seen location').lean();
    const deviceMap = new Map(devices.map(d => [d.device_id, d]));

    // 1. Fetch Telemetry Readings
    const readingsFilter = { org_id: req.org_id };
    if (device_id) readingsFilter.device_id = String(device_id);
    const readings = await Reading.find(readingsFilter).sort({ timestamp: -1 }).limit(maxLogs);

    // 2. Fetch Tap Logs
    const tapFilter = { device_id: device_id && deviceMap.has(String(device_id)) ? String(device_id) : { $in: [...deviceMap.keys()] } };
    const tapLogs = await TapLog.find(tapFilter).sort({ timestamp: -1 }).limit(maxLogs);

    // 3. Format Telemetry entries
    const telemetryEntries = readings.map(r => {
      const dev = deviceMap.get(r.device_id);
      return {
        id: `reading_${r._id}`,
        timestamp: r.timestamp,
        event_type: 'telemetry',
        device_id: r.device_id,
        device_name: dev?.name || r.device_id,
        device_type: r.device_type || dev?.device_type || 'unknown',
        status: 'online',
        summary: `Ingested ${r.device_type} telemetry feed`,
        payload: r.payload,
        source: 'Sensor Network',
      };
    });

    // 4. Format Tap entries
    const tapEntries = tapLogs.map(t => {
      const dev = deviceMap.get(t.device_id);
      return {
        id: `tap_${t._id}`,
        timestamp: t.timestamp,
        event_type: 'tap',
        device_id: t.device_id,
        device_name: dev?.name || t.device_id,
        device_type: dev?.device_type || 'nfc_reader',
        status: t.forwardedLocal || t.forwardedMain ? 'success' : 'warning',
        summary: `NFC/RFID Card Tap: UID [${t.uid}] (${t.tag_type} ${t.type})`,
        payload: {
          uid: t.uid,
          tag_type: t.tag_type,
          type: t.type,
          flapid: t.flapid,
          business_id: t.business_id,
          targetResponse: t.targetResponse,
        },
        source: 'Tap Controller',
      };
    });

    // 5. Combine and Sort Chronologically
    let combinedLogs = [...telemetryEntries, ...tapEntries];

    // Apply Filter by Event Type if provided
    if (event_type && event_type !== 'all') {
      combinedLogs = combinedLogs.filter(l => l.event_type === event_type);
    }

    // Apply Search Filter if provided
    if (search) {
      const q = search.toLowerCase();
      combinedLogs = combinedLogs.filter(l =>
        l.device_id.toLowerCase().includes(q) ||
        l.device_name.toLowerCase().includes(q) ||
        l.summary.toLowerCase().includes(q) ||
        JSON.stringify(l.payload).toLowerCase().includes(q)
      );
    }

    // Sort Newest First
    combinedLogs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    const resultLogs = combinedLogs.slice(0, maxLogs);

    res.json({
      status: 'success',
      totalCount: resultLogs.length,
      devicesCount: devices.length,
      logs: resultLogs,
    });
  } catch (err) {
    console.error('System logs aggregation error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to aggregate system logs' });
  }
});

// ---- LORA MESH TWO-WAY WALKIE-TALKIE & OUTBOX QUEUE ENDPOINTS ----
// Persisted in MongoDB (MeshMessage) so SOS history and queued downlinks
// survive restarts. Downlinks are retried a bounded number of times so an
// un-acked message does not re-flood the mesh forever.
const OUTBOX_MAX_ATTEMPTS = 20;
const OUTBOX_MAX_AGE_MS = 60 * 60 * 1000;

const toClientMessage = (m) => ({
  _id: String(m._id),
  gateway_id: m.gateway_id,
  device_id: m.device_id,
  origin_node: m.origin_node,
  target_node: m.target_node,
  message_type: m.message_type,
  text: m.text,
  alert_level: m.alert_level,
  battery_mv: m.battery_mv,
  hops_left: m.hops_left,
  rssi: m.rssi,
  snr: m.snr,
  is_downlink: m.direction === 'downlink' || undefined,
  kind: m.kind || 'msg',
  sos_type: m.sos_type || null,
  lat: m.lat ?? null,
  lon: m.lon ?? null,
  acc: m.acc ?? null,
  // downlink: sent = transmitted by the gateway; confirmed = the walkie ACKed it
  sent: m.direction === 'downlink' ? !!m.delivered : undefined,
  confirmed: m.direction === 'downlink' ? !!m.confirmed : undefined,
  confirmed_by: m.confirmed_by ?? undefined,
  timestamp: new Date(m.timestamp).toISOString(),
});

const recentMeshMessages = async (limit = 100) => {
  const docs = await MeshMessage.find({ kind: { $ne: 'control' } }).sort({ timestamp: -1 }).limit(limit).lean();
  return docs.reverse().map(toClientMessage);
};

/**
 * @route   POST /v1/devices/messages
 * @desc    Uplink endpoint for ESP Gateway to post text/SOS messages from LoRa Mesh walkie-talkies
 */
// The same walkie packet can reach the server through several gateways (the ESP gateway
// and ESP32 weather stations acting as gateways): keep it once when msg_id is sent.
const recentUplinks = new Map(); // "origin:msg_id" -> time
const UPLINK_DEDUP_MS = 2 * 60 * 1000;
const isDuplicateUplink = (origin, msgId) => {
  if (msgId === undefined || msgId === null || !Number.isFinite(Number(msgId))) return false;
  const now = Date.now();
  for (const [k, t] of recentUplinks) { if (now - t > UPLINK_DEDUP_MS) recentUplinks.delete(k); else break; }
  const key = `${Number(origin) || 0}:${Number(msgId)}`;
  if (recentUplinks.has(key)) return true;
  recentUplinks.set(key, now);
  return false;
};

router.post('/messages', requireDeviceOrUser, async (req, res) => {
  try {
    const { gateway_id, origin_node, target_node, message_type, text, alert_level, battery_mv, hops_left, rssi, snr } = req.body;
    if (isDuplicateUplink(origin_node, req.body.msg_id)) {
      return res.status(200).json({ status: 'duplicate', message: 'Message already received via another gateway' });
    }
    const parsed = parseMeshText(text, { messageType: message_type, alertLevel: alert_level });

    console.log(`[LORA MESH UPLINK ${parsed.kind.toUpperCase()}]: Node #${origin_node} -> Target #${target_node || 0} (${message_type}): "${text}" (Alert: ${alert_level}, RSSI: ${rssi}dBm)`);

    const doc = await MeshMessage.create({
      ...parsed,
      direction: 'uplink',
      gateway_id: String(gateway_id || 'esp_gateway_node_01'),
      device_id: `flap-walkie-${String(origin_node).padStart(3, '0')}`,
      origin_node: Number(origin_node) || 0,
      target_node: Number(target_node) || 0,
      message_type: parsed.kind === 'sos' ? 'sos' : String(message_type || 'text'),
      text: String(text || '').substring(0, 256),
      alert_level: parsed.kind === 'sos' ? Math.max(2, Number(alert_level) || 0) : Number(alert_level) || 0,
      battery_mv: Number(battery_mv) || 0,
      hops_left: Number(hops_left) || 0,
      rssi: Number(rssi) || 0,
      snr: Number(snr) || 0,
    });
    const msgData = toClientMessage(doc);

    // Broadcast real-time Socket.io events
    const io = req.app.get('io');
    if (io) {
      io.emit('new_mesh_message', msgData);
      io.emit('new_telemetry', {
        device_id: msgData.device_id,
        device_type: 'walkie_talkie_v1',
        timestamp: msgData.timestamp,
        payload: {
          text_msg: msgData.text,
          mesh_origin_node: msgData.origin_node,
          alert_level: msgData.alert_level,
          battery_mv: msgData.battery_mv,
          mesh_hops_left: msgData.hops_left,
          rssi: msgData.rssi,
          snr: msgData.snr
        }
      });

      if (msgData.kind === 'sos_cancel') {
        io.emit('sos_cancelled', { origin_node: msgData.origin_node, timestamp: msgData.timestamp });
      }
      if (msgData.lat !== null && msgData.lon !== null) {
        io.emit('mesh_node_location', {
          origin_node: msgData.origin_node, lat: msgData.lat, lon: msgData.lon, acc: msgData.acc, timestamp: msgData.timestamp,
        });
      }

      // Emit dedicated new_sos_alert if walkie uplink is an SOS
      if (msgData.kind === 'sos') {
        io.emit('new_sos_alert', {
          sos_type: msgData.sos_type,
          lat: msgData.lat,
          lon: msgData.lon,
          acc: msgData.acc,
          _id: msgData._id,
          source: 'mesh_message',
          source_type: 'LoRa Walkie-Talkie',
          device_id: msgData.device_id,
          origin_node: msgData.origin_node,
          target_node: msgData.target_node,
          alert_level: msgData.alert_level || 2,
          alert_level_name: msgData.alert_level === 1 ? 'WARNING' : 'EMERGENCY SOS',
          message: msgData.text,
          timestamp: msgData.timestamp,
          battery_mv: msgData.battery_mv,
          rssi: msgData.rssi,
          snr: msgData.snr,
          hops_left: msgData.hops_left
        });
      }
    }

    res.json({ status: 'success', message: 'Uplink message ingested', msg_id: msgData._id });
  } catch (err) {
    console.error('Error ingesting uplink mesh message:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * @route   POST /v1/devices/send-message
 * @desc    Send a message from FlapMain Cloud web app down to LoRa Mesh walkie-talkie devices
 */
router.post('/send-message', authenticateUser, async (req, res) => {
  try {
    const { target_node, text, alert_level, gateway_id } = req.body;
    if (!text || String(text).trim().length === 0) {
      return res.status(400).json({ status: 'error', message: 'Text message cannot be empty' });
    }

    const alertLvl = Number(alert_level) || 0;
    const doc = await MeshMessage.create({
      direction: 'downlink',
      gateway_id: String(gateway_id || 'esp_gateway_node_01'),
      device_id: 'Cloud Base Station (Web Dashboard)',
      origin_node: 0,
      target_node: Number(target_node) || 0,
      message_type: alertLvl > 0 ? 'sos' : 'text',
      // LoRa packet text field is 32 bytes incl. NUL: cut at 31 bytes on a character boundary
      text: utf8Truncate(String(text).trim(), 31),
      alert_level: alertLvl,
      delivered: false,
    });
    const outboxItem = {
      outbox_id: String(doc._id),
      gateway_id: doc.gateway_id,
      target_node: doc.target_node,
      text: doc.text,
      alert_level: doc.alert_level,
      delivered: false,
      createdAt: doc.timestamp.toISOString(),
    };
    console.log(`[LORA MESH DOWNLINK QUEUED]: ID ${outboxItem.outbox_id} for Target #${outboxItem.target_node}: "${outboxItem.text}"`);

    const msgData = toClientMessage(doc);

    // Broadcast Socket.io event so web UI displays outgoing chat instantly
    const io = req.app.get('io');
    if (io) {
      io.emit('new_mesh_message', msgData);
      if (msgData.alert_level > 0 || msgData.message_type === 'sos') {
        io.emit('new_sos_alert', {
          _id: msgData._id,
          source: 'mesh_message',
          source_type: 'Base Station Broadcast',
          device_id: 'Cloud Base Station',
          origin_node: 0,
          target_node: msgData.target_node,
          alert_level: msgData.alert_level,
          alert_level_name: msgData.alert_level === 1 ? 'WARNING' : 'EMERGENCY SOS',
          message: msgData.text,
          timestamp: msgData.timestamp
        });
      }
    }

    res.json({ status: 'success', message: 'Message queued for LoRa Mesh transmission', outbox: outboxItem });
  } catch (err) {
    console.error('Error queuing downlink message:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * @route   GET /v1/devices/messages/history
 * @desc    Fetch recent LoRa Mesh chat/text/SOS message history
 */
router.get('/messages/history', authenticateUser, async (req, res) => {
  try {
    res.json({ status: 'success', messages: await recentMeshMessages(100) });
  } catch (err) {
    console.error('Error fetching mesh history:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch mesh message history' });
  }
});

/**
 * @route   GET /v1/devices/sos/history
 * @desc    Fetch unified Emergency SOS alert history across both Walkies and Weather Station telemetry
 */
router.get('/sos/history', authenticateUser, async (req, res) => {
  try {
    // 1. SOS alerts from LoRa Mesh Walkie-Talkies
    const meshSosDocs = await MeshMessage.find({ $or: [{ alert_level: { $gt: 0 } }, { message_type: 'sos' }] })
      .sort({ timestamp: -1 }).limit(100).lean();
    // An SOS counts as cancelled if the same node sent SOS-CANCEL afterwards
    const cancels = await MeshMessage.find({ kind: 'sos_cancel' }).sort({ timestamp: -1 }).limit(200).select('origin_node timestamp').lean();
    const cancelledAfter = (node, ts) => cancels.some(c => c.origin_node === node && c.timestamp > ts);
    const meshSos = meshSosDocs.filter(d => d.kind !== 'sos_cancel').map(d => ({ ...toClientMessage(d), cancelled: cancelledAfter(d.origin_node, d.timestamp) })).map(m => ({
      sos_type: m.sos_type,
      lat: m.lat,
      lon: m.lon,
      acc: m.acc,
      cancelled: m.cancelled,
      _id: m._id,
      source: 'mesh_message',
      source_type: 'LoRa Walkie-Talkie',
      device_id: m.device_id,
      origin_node: m.origin_node,
      target_node: m.target_node,
      alert_level: m.alert_level || 2,
      alert_level_name: m.alert_level === 1 ? 'WARNING' : 'EMERGENCY SOS',
      message: m.text,
      timestamp: m.timestamp,
      battery_mv: m.battery_mv,
      rssi: m.rssi,
      snr: m.snr,
      hops_left: m.hops_left
    }));

    // 2. SOS alerts from MongoDB Reading collection (Weather Stations & Hardware nodes)
    const telemetrySosDocs = await Reading.find({
      org_id: req.org_id,
      $or: [
        { 'payload.alert_level': { $gt: 0 } },
        { 'payload.text_msg': { $regex: /sos|emergency/i } }
      ]
    }).sort({ timestamp: -1 }).limit(100);

    const telemetrySos = telemetrySosDocs.map(r => {
      const p = r.payload || {};
      return {
        _id: r._id,
        source: 'telemetry',
        source_type: r.device_type === 'weather_station_v1' ? 'Weather Station AWS' : 'Hardware Node',
        device_id: r.device_id,
        origin_node: p.mesh_origin_node !== undefined ? Number(p.mesh_origin_node) : 1,
        target_node: p.target_node !== undefined ? Number(p.target_node) : 0,
        alert_level: p.alert_level !== undefined ? Number(p.alert_level) : 1,
        alert_level_name: p.alert_level_name || (p.alert_level > 1 ? 'EMERGENCY SOS' : 'WARNING'),
        message: p.text_msg || `Emergency SOS Alert on Station Node #${p.mesh_origin_node || 1}`,
        timestamp: r.timestamp,
        battery_mv: p.battery_mv,
        battery_pct: p.battery_pct,
        rssi: p.rssi,
        snr: p.snr,
        temperature: p.temperature,
        wind_speed: p.wind_speed,
        mq9_gas: p.mq9_gas
      };
    });

    const combined = [...meshSos, ...telemetrySos];
    combined.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    // Deduplicate by origin_node and approximate timestamp (within 2 seconds)
    const seen = new Set();
    const uniqueSos = [];
    for (const item of combined) {
      const key = `${item.origin_node}_${Math.floor(new Date(item.timestamp).getTime() / 2000)}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueSos.push(item);
      }
    }

    res.json({
      status: 'success',
      count: uniqueSos.length,
      alerts: uniqueSos
    });
  } catch (err) {
    console.error('Error fetching SOS history:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * @route   GET /v1/devices/:id/outbox
 * @desc    Poll pending downlink outbox messages for ESP Gateway
 */
const OUTBOX_CLAIM_MS = 30 * 1000;
router.get('/:id/outbox', requireDeviceOrUser, async (req, res) => {
  try {
    // Oldest undelivered downlink that is still within its retry budget and age.
    const pending = await MeshMessage.findOneAndUpdate(
      {
        direction: 'downlink',
        delivered: false,
        delivery_attempts: { $lt: OUTBOX_MAX_ATTEMPTS },
        timestamp: { $gte: new Date(Date.now() - OUTBOX_MAX_AGE_MS) },
        // picked up by another gateway in the last 30 s: wait for its delivery report
        $or: [{ claimed_at: null }, { claimed_at: { $lt: new Date(Date.now() - OUTBOX_CLAIM_MS) } }],
      },
      { $inc: { delivery_attempts: 1 }, $set: { claimed_at: new Date() } },
      { sort: { timestamp: 1 }, new: true }
    ).lean();

    if (!pending) return res.json({ has_message: false });
    res.json({
      has_message: true,
      outbox_id: String(pending._id),
      target_node: pending.target_node,
      text: pending.text,
      alert_level: pending.alert_level
    });
  } catch (err) {
    console.error('Outbox poll error:', err);
    res.status(500).json({ has_message: false });
  }
});

/**
 * @route   POST /v1/devices/outbox/:outboxId/ack
 * @desc    Acknowledge that a queued outbox message was transmitted over 433MHz LoRa
 */
router.post('/outbox/:outboxId/ack', requireDeviceOrUser, async (req, res) => {
  const { outboxId } = req.params;
  if (!mongoose.isValidObjectId(outboxId)) {
    return res.status(400).json({ status: 'error', message: 'Invalid outbox id' });
  }
  await MeshMessage.updateOne({ _id: outboxId, direction: 'downlink' }, { $set: { delivered: true } }).catch(() => {});
  console.log(`[LORA MESH DOWNLINK ACKNOWLEDGED]: Message ${outboxId} delivered to mesh.`);
  const io = req.app.get('io');
  if (io) io.emit('mesh_message_sent', { _id: outboxId });
  res.json({ status: 'success', message: 'Outbox message acknowledged' });
});

/**
 * @route   POST /v1/devices/outbox/:outboxId/confirm   { node }
 * @desc    The gateway heard the target walkie's ACK for this downlink message
 */
router.post('/outbox/:outboxId/confirm', requireDeviceOrUser, async (req, res) => {
  const { outboxId } = req.params;
  if (!mongoose.isValidObjectId(outboxId)) {
    return res.status(400).json({ status: 'error', message: 'Invalid outbox id' });
  }
  const node = Number(req.body && req.body.node);
  const doc = await MeshMessage.findOneAndUpdate(
    { _id: outboxId, direction: 'downlink' },
    { $set: { delivered: true, confirmed: true, confirmed_by: Number.isFinite(node) ? node : null, confirmed_at: new Date() } },
    { new: true }
  ).lean().catch(() => null);
  if (!doc) return res.status(404).json({ status: 'error', message: 'Outbox message not found' });
  console.log(`[LORA MESH DOWNLINK CONFIRMED]: Message ${outboxId} confirmed by node #${node}`);
  const io = req.app.get('io');
  if (io) io.emit('mesh_message_confirmed', { _id: outboxId, node: doc.confirmed_by });
  res.json({ status: 'success' });
});

/**
 * @route   GET /v1/devices/mesh/nodes
 * @desc    Every radio on the LoRa mesh: registered devices (stations, walkies) plus walkies
 *          seen in mesh traffic, with last seen, battery, signal, last location and SOS state.
 */
router.get('/mesh/nodes', authenticateUser, async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const nodes = new Map(); // radio node -> info
    const get = (id) => {
      if (!nodes.has(id)) nodes.set(id, { node: id, name: WALKIE_NAMES[id] || null, role: id >= 100 ? 'walkie' : 'station', registered: false });
      return nodes.get(id);
    };

    const devices = await Device.find({ org_id: req.org_id })
      .select('device_id name location device_type node_id aliases latitude longitude status last_seen heard_by').lean();
    for (const d of devices) {
      const id = radioNodeOf(d);
      if (!id) continue;
      Object.assign(get(id), {
        name: d.name,
        device_id: d.device_id,
        device_type: d.device_type,
        role: d.device_type === 'weather_station_v1' ? 'station' : d.device_type === 'walkie_talkie_v1' ? 'walkie' : get(id).role,
        location: d.location || '',
        lat: d.latitude ?? null,
        lon: d.longitude ?? null,
        status: d.status,
        last_seen: d.last_seen,
        heard_by: d.heard_by || [],
        registered: true,
      });
    }

    // Latest uplink of each kind per origin node
    const latest = await MeshMessage.aggregate([
      { $match: { direction: 'uplink', timestamp: { $gte: since } } },
      { $sort: { timestamp: -1 } },
      { $group: {
        _id: { node: '$origin_node', kind: '$kind' },
        doc: { $first: '$$ROOT' },
      } },
    ]);
    for (const { _id, doc } of latest) {
      if (_id.node === 0) continue;
      const n = get(_id.node);
      const ts = doc.timestamp;
      if (!n.last_heard || ts > n.last_heard) {
        Object.assign(n, { last_heard: ts, battery_mv: doc.battery_mv, rssi: doc.rssi, snr: doc.snr, gateway_id: doc.gateway_id });
      }
      if (_id.kind === 'msg' || _id.kind === undefined) { n.last_text = doc.text; n.last_text_at = ts; }
      if (doc.lat != null && (!n.loc_at || ts > n.loc_at)) Object.assign(n, { last_lat: doc.lat, last_lon: doc.lon, last_acc: doc.acc, loc_at: ts });
      if (_id.kind === 'sos') n.sos_at = ts, n.sos_type = doc.sos_type;
      if (_id.kind === 'sos_cancel') n.sos_cancel_at = ts;
    }
    for (const n of nodes.values()) {
      n.sos_active = !!(n.sos_at && (!n.sos_cancel_at || n.sos_cancel_at < n.sos_at) && Date.now() - new Date(n.sos_at) < 3600 * 1000);
    }

    res.json({ status: 'success', nodes: [...nodes.values()].sort((a, b) => a.node - b.node) });
  } catch (error) {
    console.error('Mesh nodes error:', error);
    res.status(500).json({ status: 'error', message: 'Failed to list mesh nodes' });
  }
});

/**
 * @route   GET /v1/devices/telemetry/history
 * @desc    Fetch historical weather & sensor telemetry for graph time ranges (live, 3h, 6h, 12h, 24h, 7d, 30d)
 *          Supports filtering by origin_node (LoRa mesh station ID) and device_id
 */
router.get('/telemetry/history', authenticateUser, async (req, res) => {
  try {
    const { range = '3h', device_id, origin_node, start_date, end_date, limit = 1000 } = req.query;

    const filter = { org_id: req.org_id };
    if (device_id && device_id !== 'all') {
      filter.device_id = String(device_id);
    } else {
      // If fetching weather telemetry across nodes, ensure we only match weather telemetry records
      filter.$or = [
        { device_type: 'weather_station_v1' },
        { 'payload.wind_speed': { $exists: true } },
        { 'payload.temperature': { $exists: true } },
        { 'payload.mesh_origin_node': { $exists: true } },
        { 'payload.rain_tips': { $exists: true } },
        { 'payload.rain_mm': { $exists: true } }
      ];
    }

    if (origin_node && origin_node !== 'all') {
      filter['payload.mesh_origin_node'] = Number(origin_node);
    }

    if (start_date || end_date) {
      filter.timestamp = {};
      if (start_date) filter.timestamp.$gte = new Date(start_date);
      if (end_date) filter.timestamp.$lte = new Date(end_date);
    } else {
      const now = new Date();
      let startTime = new Date();

      switch (range) {
        case 'live':
          startTime = new Date(now.getTime() - 15 * 60 * 1000); // last 15 mins
          break;
        case '1h':
          startTime = new Date(now.getTime() - 60 * 60 * 1000); // last 1 hr
          break;
        case '3h':
          startTime = new Date(now.getTime() - 3 * 60 * 60 * 1000);
          break;
        case '6h':
          startTime = new Date(now.getTime() - 6 * 60 * 60 * 1000);
          break;
        case '12h':
          startTime = new Date(now.getTime() - 12 * 60 * 60 * 1000);
          break;
        case '24h':
        case '1d':
          startTime = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          break;
        case '7d':
        case '1w':
        case '7w':
          startTime = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
          break;
        case '30d':
        case '1m':
          startTime = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
          break;
        default:
          startTime = new Date(now.getTime() - 3 * 60 * 60 * 1000);
      }

      filter.timestamp = { $gte: startTime };
    }

    const queryLimit = Math.min(Math.max(Number(limit) || 1000, 10), 3000);

    // Fetch latest readings up to limit (newest first, then reverse for chronological graph order)
    const readingsDesc = await Reading.find(filter)
      .sort({ timestamp: -1 })
      .limit(queryLimit);
    const readings = readingsDesc.reverse();

    const formatted = readings.map(r => {
      const ts = new Date(r.timestamp);
      const isLongRange = range === '7d' || range === '1w' || range === '7w' || range === '30d' || range === '1m' || !!start_date;
      const timeLabel = isLongRange
        ? `${ts.getMonth()+1}/${ts.getDate()} ${ts.getHours().toString().padStart(2,'0')}:${ts.getMinutes().toString().padStart(2,'0')}`
        : ts.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: range === 'live' ? '2-digit' : undefined });

      return {
        _id: r._id,
        timestamp: r.timestamp,
        timeLabel,
        deviceId: r.device_id,
        originNode: r.payload?.mesh_origin_node !== undefined ? Number(r.payload.mesh_origin_node) : 1,
        temp: r.payload?.temperature !== undefined ? Number(r.payload.temperature) : null,
        humidity: r.payload?.humidity !== undefined ? Number(r.payload.humidity) : null,
        windSpeed: r.payload?.wind_speed !== undefined ? Number(r.payload.wind_speed) : null,
        windDirection: r.payload?.wind_direction || 'None',
        rainTips: r.payload?.rain_tips !== undefined ? Number(r.payload.rain_tips) : (r.payload?.rain_mm !== undefined ? Number(r.payload.rain_mm) : (r.payload?.rainfall !== undefined ? Number(r.payload.rainfall) : null)),
        rainMm: r.payload?.rain_mm !== undefined ? Number(r.payload.rain_mm) : (r.payload?.rain_tips !== undefined ? Number(r.payload.rain_tips) : (r.payload?.rainfall !== undefined ? Number(r.payload.rainfall) : null)),
        mq3Gas: r.payload?.mq3_gas !== undefined ? Number(r.payload.mq3_gas) : (r.payload?.mq9_gas !== undefined ? Number(r.payload.mq9_gas) : null),
        mq9Gas: r.payload?.mq9_gas !== undefined ? Number(r.payload.mq9_gas) : (r.payload?.mq3_gas !== undefined ? Number(r.payload.mq3_gas) : null),
        mq2Gas: r.payload?.mq2_gas !== undefined ? Number(r.payload.mq2_gas) : null,
        aqi: r.payload?.aqi !== undefined ? Number(r.payload.aqi) : null,
        aqiCategory: r.payload?.aqi_category || null,
        coPpm: r.payload?.co_ppm !== undefined ? Number(r.payload.co_ppm) : null,
        smokePpm: r.payload?.smoke_ppm !== undefined ? Number(r.payload.smoke_ppm) : null,
        pressure: r.payload?.pressure !== undefined ? Number(r.payload.pressure) : null,
        altitude: r.payload?.altitude !== undefined ? Number(r.payload.altitude) : (r.payload?.pressure ? Number((44330 * (1 - Math.pow(r.payload.pressure / 101325, 0.1903))).toFixed(1)) : null),
        light: r.payload?.light !== undefined ? Number(r.payload.light) : null,
        batteryMv: r.payload?.battery_mv !== undefined ? Number(r.payload.battery_mv) : null,
        batteryPct: r.payload?.battery_pct !== undefined ? Number(r.payload.battery_pct) : (r.payload?.battery_mv ? Math.max(0, Math.min(100, Math.round(((r.payload.battery_mv - 3300) / 900) * 100))) : null),
        batteryLevel: r.payload?.battery_level || null,
        signalLevel: r.payload?.signal_level || null,
        alertLevel: r.payload?.alert_level !== undefined ? Number(r.payload.alert_level) : 0,
        alertLevelName: r.payload?.alert_level_name || 'NORMAL',
        heatIndex: r.payload?.heat_index !== undefined ? Number(r.payload.heat_index) : (r.payload?.temperature !== undefined ? Number(r.payload.temperature) : null),
        windLevel: r.payload?.wind_level || null,
        airQualityLevel: r.payload?.air_quality_level || null,
        rssi: r.payload?.rssi !== undefined ? Number(r.payload.rssi) : null,
        snr: r.payload?.snr !== undefined ? Number(r.payload.snr) : null,
      };
    });

    // Calculate aggregate statistics for the timeframe
    const validTemps = formatted.map(r => r.temp).filter(v => v !== null && !isNaN(v));
    const validHums = formatted.map(r => r.humidity).filter(v => v !== null && !isNaN(v));
    const validWinds = formatted.map(r => r.windSpeed).filter(v => v !== null && !isNaN(v));
    const validPress = formatted.map(r => r.pressure).filter(v => v !== null && !isNaN(v));
    const validBatts = formatted.map(r => r.batteryMv).filter(v => v !== null && !isNaN(v));
    const validRains = formatted.map(r => r.rainMm).filter(v => v !== null && !isNaN(v));

    const stats = {
      temp: validTemps.length ? {
        min: Math.min(...validTemps),
        max: Math.max(...validTemps),
        avg: Number((validTemps.reduce((a, b) => a + b, 0) / validTemps.length).toFixed(1))
      } : null,
      humidity: validHums.length ? {
        min: Math.min(...validHums),
        max: Math.max(...validHums),
        avg: Number((validHums.reduce((a, b) => a + b, 0) / validHums.length).toFixed(1))
      } : null,
      rain: validRains.length ? {
        min: Math.min(...validRains),
        max: Math.max(...validRains),
        avg: Number((validRains.reduce((a, b) => a + b, 0) / validRains.length).toFixed(2)),
        latest: validRains[validRains.length - 1]
      } : null,
      windSpeed: validWinds.length ? {
        max: Math.max(...validWinds),
        avg: Number((validWinds.reduce((a, b) => a + b, 0) / validWinds.length).toFixed(1))
      } : null,
      pressure: validPress.length ? {
        min: Math.min(...validPress),
        max: Math.max(...validPress),
        avg: Math.round(validPress.reduce((a, b) => a + b, 0) / validPress.length)
      } : null,
      batteryMv: validBatts.length ? {
        min: Math.min(...validBatts),
        max: Math.max(...validBatts),
        avg: Math.round(validBatts.reduce((a, b) => a + b, 0) / validBatts.length)
      } : null,
    };

    // Query all distinct active nodes present across the entire time window
    const distinctRaw = await Reading.distinct('payload.mesh_origin_node', filter);
    const readingActiveNodes = Array.from(new Set(
      distinctRaw.filter(n => n !== undefined && n !== null).map(Number)
    )).sort((a, b) => a - b);

    // Query registered weather stations to include station metadata (names & locations)
    const registeredStations = await Device.find({
      org_id: req.org_id,
      $or: [
        { device_type: 'weather_station_v1' },
        { node_id: { $ne: null } }
      ]
    }).select('device_id name location node_id status last_seen aliases latitude longitude heard_by');

    const stationsMeta = registeredStations.filter(s => radioNodeOf(s)).map(s => ({
      nodeId: radioNodeOf(s), // what it transmits as (e.g. a station registered as 1003 sends 235)
      deviceId: s.device_id,
      name: s.name,
      location: s.location,
      status: s.status,
      lastSeen: s.last_seen
    }));

    const allNodeIds = Array.from(new Set([
      ...readingActiveNodes,
      ...registeredStations.map(radioNodeOf).filter(Boolean)
    ])).sort((a, b) => a - b);

    res.json({
      status: 'success',
      range: start_date ? 'custom' : range,
      count: formatted.length,
      activeNodes: allNodeIds.length > 0 ? allNodeIds : [1, 2, 3, 4],
      stations: stationsMeta,
      stats,
      readings: formatted
    });
  } catch (error) {
    console.error('Error fetching telemetry history:', error);
    res.status(500).json({ status: 'error', message: 'Failed to fetch telemetry history' });
  }
});

module.exports = router;


