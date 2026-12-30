# FlapMain IoT & Telemetry — Third-Party API Integration Guide

This document provides complete instructions on how external software platforms (Hospital EMRs, Clinic Management SaaS, FlapCard, custom enterprise web/mobile applications) can integrate with the **FlapMain IoT & Sensor Telemetry System**.

---

## 1. System Endpoints & Environment Base URLs

| Environment | Base URL | API Base | WebSocket Stream (Socket.io) |
| :--- | :--- | :--- | :--- |
| **Live Production Server** | `https://main.esainnovation.com` | `https://main.esainnovation.com/api` | `wss://main.esainnovation.com` |
| **Local Gateway / Edge Server** | `http://<edge-ip>:5051` | `http://<edge-ip>:5051/api` | `ws://<edge-ip>:5051` |

---

## 2. Authentication & Authorization

FlapMain supports two security authentication schemes depending on the calling entity:

### A. Bearer Token (User / External System API Access)
Add the JWT token in the HTTP Authorization header:
```http
Authorization: Bearer <YOUR_JWT_TOKEN>
```

### B. Device Credentials (IoT Hardware & Gateway Ingestion)
Hardware devices and gateway proxies authenticate via custom HTTP headers:
```http
X-Device-Id: <FLAPMAIN_DEVICE_ID>
X-Device-Key: <FLAPMAIN_DEVICE_KEY>
```

---

## 3. Scale Measurement Trigger API (Initiate Device Reading)

Third-party applications can initiate a weight & height measurement session for any scale device registered in FlapMain. This prepares the hardware device and binds incoming sensor telemetry directly to your external patient or user identifier.

### Endpoint: Initiate Scale Measurement
- **HTTP Method:** `POST`
- **URL Path:** `/v1/devices/:device_id/trigger` (or `/v1/devices/trigger`)
- **Full Production URL:** `https://main.esainnovation.com/api/v1/devices/:device_id/trigger`

#### Request Headers
```http
Content-Type: application/json
Authorization: Bearer <YOUR_JWT_TOKEN>
```

#### Request Body (JSON)
```json
{
  "device_id": "flap-weight and height sensor-yftb",
  "external_user_id": "PATIENT-1042",
  "user_name": "John Doe",
  "callback_url": "https://your-platform.com/api/v1/webhooks/scale-readings",
  "notes": "Annual health assessment"
}
```

| Parameter | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `device_id` | `String` | **Yes** | Target scale device ID (e.g. `scale_hw_001` or `flap-weight and height sensor-yftb`) |
| `external_user_id` | `String` | **Yes** | Patient / User ID from your third-party system |
| `user_name` | `String` | Optional | Display name of the user / patient |
| `callback_url` | `String` | Optional | Webhook URL to automatically receive the completed measurement data |
| `notes` | `String` | Optional | Additional metadata notes attached to this measurement session |

#### Successful Response (`200 OK`)
```json
{
  "status": "success",
  "session_id": "trig_1723600000000",
  "device_id": "flap-weight and height sensor-yftb",
  "external_user_id": "PATIENT-1042",
  "user_name": "John Doe",
  "callback_url": "https://your-platform.com/api/v1/webhooks/scale-readings",
  "message": "Device trigger session initiated successfully. Scale ready for measurement."
}
```

---

### Endpoint: Poll Device Trigger Status
- **HTTP Method:** `GET`
- **URL Path:** `/v1/devices/:device_id/trigger-status`
- **Full Production URL:** `https://main.esainnovation.com/api/v1/devices/:device_id/trigger-status`

#### Successful Response (`200 OK`)
```json
{
  "device_id": "flap-weight and height sensor-yftb",
  "active_trigger": {
    "session_id": "trig_1723600000000",
    "external_user_id": "PATIENT-1042",
    "user_name": "John Doe",
    "status": "ready",
    "timestamp": "2026-08-14T16:15:00.000Z"
  },
  "latest_reading": {
    "weight_kg": 72.5,
    "height_cm": 175.0,
    "bmi": 23.67,
    "timestamp": "2026-08-14T16:15:20.000Z"
  }
}
```

---

## 4. Automatic Webhook Push Delivery

When a user steps on the scale and the weight/height measurement settles, FlapMain automatically executes an **HTTP POST request** to the `callback_url` specified during trigger initiation.

### Webhook Event: `scale.measurement_completed`
#### Request Sent to Third-Party `callback_url`:
```http
POST https://your-platform.com/api/v1/webhooks/scale-readings
Content-Type: application/json
User-Agent: FlapMain-Webhook-Dispatcher/1.0
```

#### Webhook Payload (JSON Body)
```json
{
  "event": "scale.measurement_completed",
  "session_id": "trig_1723600000000",
  "device_id": "flap-weight and height sensor-yftb",
  "external_user_id": "PATIENT-1042",
  "user_name": "John Doe",
  "reading": {
    "weight_kg": 72.5,
    "height_cm": 175.0,
    "bmi": 23.67,
    "raw_payload": {
      "weight_kg": 72.5,
      "height_cm": 175.0,
      "device_type": "weight_scale_v1"
    }
  },
  "timestamp": "2026-08-14T16:15:20.000Z"
}
```

---

## 5. Card Reader & NFC Tag Verification API

External systems can verify card taps or look up cardholder identity via FlapMain's Tag Lookup API.

### Endpoint: NFC Tag Lookup
- **HTTP Method:** `POST`
- **URL Path:** `/tags/lookup` (or `/v1/devices/tap`)
- **Full Production URL:** `https://main.esainnovation.com/api/tags/lookup`

#### Request Body
```json
{
  "uid": "04:A1:B2:C3:D4:E5:F6"
}
```

#### Successful Response (`200 OK`)
```json
{
  "status": "success",
  "user": {
    "flapid": "FLAP-USER-8A9K",
    "name": "Bikalpa Dhungana",
    "organization": "ESA Innovation"
  },
  "display": {
    "line1": "Bikalpa Dhungana",
    "line2": "Step on scale!",
    "line3": "Awaiting weight..."
  }
}
```

---

## 5.1 Door Locks via Partner API Key

Partners (e.g. Flap, for a business's door) can read and control the door locks of their organisation with a partner API key (FlapMain → API Keys):

```http
x-api-key: flap_partner_…
```

| Method | Path | Scope | Body |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/locks` | `read:devices` | — |
| `GET` | `/api/v1/locks/:device_id/events?limit=50` | `read:devices` | — |
| `POST` | `/api/v1/locks/:device_id/unlock` | `write:commands` | `{ "duration_s": 5, "by": "Ram (Flap Gym)" }` (1–60 s) |
| `POST` | `/api/v1/locks/:device_id/lock` | `write:commands` | `{ "by": "…" }` |
| `GET` | `/api/v1/devices/:device_id` | `read:devices` | — |

Only devices of the key's organisation are visible. The lock log shows partner commands as `<by> · <key label>` with source `partner`. A command the lock doesn't pick up within 30 s is dropped.

## 5.2 Card Reader Access Decisions (Flap)

For every tap on a card reader, FlapMain first calls Flap:

```http
POST https://flaap.me/api/device/external/access      (X-API-Key: FLAP_LOOKUP_API_KEY)
{ "device_id": "flap-nfc-notp", "uid": "04:A1:B2:C3" }      or  { "device_id": "…", "phone": { pid, challenge, ctr, mac } }
```

The answer includes the cardholder lookup (`lookup.status` ok | lost | defective | unknown | denied) and, when a Flap business owns the reader, `result` (granted / denied), `reason`, `display` (3 lines for the reader) and `unlock: { device_id, duration_s }`. FlapMain then opens that lock (only if it is in the same organisation as the reader; source `card`). If Flap can't be asked, FlapMain falls back to `check-uid` / `check-phone`. Override the URL with `FLAP_ACCESS_URL`.

## 5.3 Dynamic Stands via Partner API Key

Dynamic stands (device type `dynamic_stand`, firmware `hardwarecode/flap_dynamic_stand` for 1.8" and `hardwarecode/flap_dynamic_stand_3.5` for 3.5") are table / counter signs. Partners (e.g. Flap, for a business's stand) can read and change what they show with the same partner API key:

| Method | Path | Scope | Body |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/stands` | `read:devices` | — |
| `GET` | `/api/v1/stands/:device_id` | `read:devices` | — |
| `PUT` | `/api/v1/stands/:device_id` | `write:commands` | `{ "content": { … }, "by": "Ram (Flap Cafe)" }` |
| `PUT` | `/api/v1/stands/:device_id/logo` | `write:commands` | `{ "w": 40, "h": 40, "rgb565": "<base64>", "alpha": "<base64, optional>", "by": "…" }` |
| `DELETE` | `/api/v1/stands/:device_id/logo` | `write:commands` | — (back to the Flap logo) |
| `GET` | `/api/v1/stands/:device_id/logo` | `read:devices` | — → `{ logo: { id, w, h, rgb565, alpha } \| null }` |
| `PUT` | `/api/v1/stands/:device_id/media` | `write:commands` | `FMJ1` binary (`application/octet-stream`), `{ fmj_base64, by? }`, or raw `video/mp4` / `image/gif` / `video/webm` (when `ffmpeg` is installed on server; pass `?by=…`) |
| `DELETE` | `/api/v1/stands/:device_id/media` | `write:commands` | — (remove looping video/GIF) |
| `GET` | `/api/v1/stands/:device_id/media` | `read:devices` | — → `{ media: { id, type, w, h, fps, frames, bytes, fmj_base64 } \| null }` |

`content` (every field optional; missing fields get the default):

| Field | Type | Limit / values |
| :--- | :--- | :--- |
| `theme` | string | `brand` (Flap blue), `dark`, `light`, `warm`, `green` |
| `layout` | string | `standard` (title bar, message, footer, small QR), `qr_side` (landscape: big QR on white at the left, logo / title / message in a column on the right), `qr_portrait` (stand mounted upright like a payment standee: title bar, big QR, message below), `media_full` (3.5" stand: fullscreen looping video/GIF), `media_qr` (3.5" stand: looping video/GIF on left + payment QR and message on right). Payment layouts need `qr`; media layouts need uploaded media (`stand.media`). |
| `title` | string | ≤ 24 chars; empty = no title bar |
| `message` | string | ≤ 160 chars; `\n` for a new line; auto-sized to fit |
| `footer` | string | ≤ 32 chars |
| `qr` | string | ≤ 250 chars (link, text, or bank / Fonepay / NepalPay EMVCo payment QR); empty = no QR code. In `standard`, up to 100 sits next to the message and a longer one switches to `qr_side`. QR modules are never smaller than 2 px. |
| `show_logo` | boolean | Flap logo next to the message (not shown with a QR code) |
| `brightness` | number | 10–100 (%) |
| `widgets` | string[] | any of `clock` (HH:MM), `date` (e.g. `Mon 1 Dec`): Nepal time drawn and updated every minute by the stand itself (NTP), no republish needed. Shown in the bottom strip (`standard`), at the bottom of the column (`qr_side`) or under the message (`qr_portrait`). Stand firmware 1.3.0+. |

The current maximum is also returned as `limits.qr` by `GET /api/v1/stands`. The stand fonts are English letters, numbers and punctuation only; other characters show as `?` (QR codes accept any text). A stand shows new content within ~4 s. The response (`stand`) has `version` and `shown_version`: when they are equal the stand is showing the latest content; `online` is false when the stand has not checked in for 20 s. Only stands of the key's organisation are visible (`404` otherwise). `updated_by` is saved as `<by> · <key label>`.

**Business logo** (stand firmware 1.3.0+): `w` and `h` 8–48 px; `rgb565` = base64 of `w*h*2` bytes, RGB565 little-endian (low byte first), rows top to bottom; optional `alpha` = base64 of `w*h` bytes (0 transparent … 255 solid). The stand blends it onto the screen background, scales it down where space is short, and shows it wherever the logo goes (`show_logo`). Uploading or removing bumps the stand `version`; `content.logo_id` (read-only, ignored in `PUT … /:device_id`) and `stand.logo` (`{ id, w, h }`) show the current logo. The stand downloads the bitmap only when `logo_id` changes and keeps it in flash. Without a logo the Flap logo is shown.

**Promo video / GIF** (3.5" stand `flap_dynamic_stand_3.5` firmware 1.1.0+): `FMJ1` binary (`12`-byte little-endian header `'FMJ1'`, `uint16 w`, `uint16 h`, `uint16 fps`, `uint16 frameCount`, followed by `frameCount` entries of `uint32 frameLen` + JPEG bytes; ≤ 950 KB). Uploading from the dashboard transcodes MP4/WebM/GIF in the browser automatically; partner servers can send `FMJ1` directly or raw `video/mp4` / `image/gif` / `video/webm` (when `ffmpeg` is installed on the backend host). The 3.5" stand caches it in LittleFS and loops it offline (`media_full` or `media_qr`).

`GET /api/v1/devices/:device_id` returns `device_type: "dynamic_stand"` for these devices.

## 5.4 Card Reader Screens and Cardholder Photos (colour readers)

Colour card readers (device type `nfc_reader` running `hardwarecode/flap_cardreader_tft` **1.3.0+**, 1.8" ST7735, 160x128 landscape) show a business-defined idle screen and tap result, and the cardholder's photo. The 1.3" OLED readers ignore all of this.

| Method | Path | Scope | Body |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/readers` | `read:devices` | — |
| `GET` | `/api/v1/readers/:device_id` | `read:devices` | — |
| `PUT` | `/api/v1/readers/:device_id` | `write:commands` | `{ "content": { … }, "by": "Ram (Flap Gym)" }` |
| `PUT` | `/api/v1/readers/:device_id/logo` | `write:commands` | `{ "w", "h", "rgb565", "alpha?", "by?" }` — same format as stand logos (5.3) |
| `DELETE` | `/api/v1/readers/:device_id/logo` | `write:commands` | — (back to the Flap logo) |
| `GET` | `/api/v1/readers/:device_id/logo` | `read:devices` | — → `{ logo: { id, w, h, rgb565, alpha } \| null }` |

`content` (every field optional; missing fields get the default; `PUT` replaces the whole screen):

| Field | Type | Default | Limit / notes |
| :--- | :--- | :--- | :--- |
| `theme` | string | `dark` | `dark`, `brand`, `light`, `warm`, `green` (same colours as stands) |
| `title` | string | `FLAP Reader` | ≤ 20; idle screen, large when ≤ 13 characters |
| `line` | string | `Tap your card or phone` | ≤ 40; idle screen, wraps onto 2 lines |
| `show_logo` | boolean | `true` | business logo (or Flap logo) on the idle screen and in the result header |
| `widgets` | string[] | `[]` | `clock`, `date` in the idle screen footer (Nepal time, NTP, updated every minute) |
| `welcome` | string | `Welcome!` | ≤ 16; result title when access is granted |
| `denied` | string | `Not verified` | ≤ 16; result title when access is denied |
| `show_photo` | boolean | `true` | show the cardholder photo on the tap result |

Fonts are English letters, numbers and punctuation only. The response (`reader`) has `version` / `shown_version` (equal = the reader shows the latest screen) and `screen_online` (polled in the last 90 s; colour readers check every ~30 s while idle). `content.logo_id` is read-only.

**Cardholder photo:** when Flap's lookup returns `holder.photo` (JPEG or PNG link), FlapMain downloads it (public URLs only, ≤ 4 MB, 4 s), centre-crops and shrinks it to 64x64 and adds `photo_id` to the `/tap` reply; the reader then downloads the bitmap. A photo that is not ready within 1.5 s is skipped for that tap and ready for the next one. WebP is not supported.

## 6. Real-Time WebSockets Telemetry (Socket.io)

For dashboards requiring zero-latency telemetry streaming, connect using `socket.io-client`:

```javascript
import { io } from 'socket.io-client';

// Authenticate the socket with your partner API key (or a dashboard JWT via `auth: { token }`).
const socket = io('https://main.esainnovation.com', {
  auth: { apiKey: process.env.FLAPMAIN_API_KEY }
});

socket.on('connect', () => {
  console.log('[Socket.io] Connected to FlapMain Telemetry Stream');
});

// Event 1: Scale Trigger Initiated
socket.on('device_trigger_initiated', (data) => {
  console.log('Scale Ready for User:', data.external_user_id);
});

// Event 2: Scale Measurement Completed (with Webhook delivery state)
socket.on('scale_measurement_completed', (data) => {
  console.log('Measurement Completed:', data.reading.weight_kg, 'kg');
});

// Event 3: Global Scale Telemetry Packet
socket.on('new_scale_reading', (reading) => {
  console.log('Live Scale Packet:', reading);
});

// Event 4: Live Weather Station Telemetry Packet
socket.on('new_weather_reading', (reading) => {
  console.log('Live Weather Packet:', reading.payload.wind_speed, 'km/h,', reading.payload.temperature, '°C');
});

// Event 5: Real-Time ESP32-CAM Image Frame Packet
socket.on('new_camera_frame', (frameData) => {
  console.log('Live Camera Frame Received:', frameData.device_id, frameData.timestamp);
});

// Event 6: Hardware Control State Updated (e.g. Flash LED ON/OFF)
socket.on('camera_control_updated', (data) => {
  console.log('Camera Control State Changed:', data.device_id, data.variable, '=', data.val);
});
```

---

## 6.1 Direct Camera Frame Upload & MJPEG Cloud Proxy Stream API

External applications and cameras can push image frames directly to FlapMain cloud:

### Endpoint: Upload Camera JPEG Frame
- **HTTP Method:** `POST`
- **Full Production URL:** `https://main.esainnovation.com/api/v1/devices/camera/upload`
- **Headers:** `Content-Type: image/jpeg` or `application/json`, `X-Device-Id: flap-esp32-cam-001`, `X-Device-Key: <DEVICE_KEY>`

### Endpoint: Global Cloud MJPEG Stream Proxy
- **HTTP Method:** `GET`
- **Full Production URL:** `https://main.esainnovation.com/api/v1/devices/:device_id/camera/stream`
- **Description:** Produces a live `multipart/x-mixed-replace` HTTP MJPEG video stream accessible from any browser or application worldwide.

### Endpoint: Remote Camera Hardware Parameter Control
- **HTTP Method:** `POST`
- **Full Production URL:** `https://main.esainnovation.com/api/v1/devices/:device_id/control`
- **Request Body (JSON):**
  ```json
  {
    "variable": "flash",
    "val": 1
  }
  ```

---

## 7. Integration Code Examples

### A. cURL Example (Trigger Scale Measurement)
```bash
curl -X POST "https://main.esainnovation.com/api/v1/devices/flap-weight%20and%20height%20sensor-yftb/trigger" \
  -H "Content-Type: application/json" \
  -d '{
    "device_id": "flap-weight and height sensor-yftb",
    "external_user_id": "PATIENT-1042",
    "user_name": "John Doe",
    "callback_url": "https://myclinic.com/api/webhooks/scale"
  }'
```

### B. Node.js / JavaScript Example
```javascript
const axios = require('axios');

const FLAPMAIN_HOST = 'https://main.esainnovation.com';

async function triggerScaleReading(deviceId, externalUserId, userName, webhookUrl) {
  try {
    const response = await axios.post(`${FLAPMAIN_HOST}/api/v1/devices/${encodeURIComponent(deviceId)}/trigger`, {
      device_id: deviceId,
      external_user_id: externalUserId,
      user_name: userName,
      callback_url: webhookUrl
    });

    console.log('Trigger Session Created:', response.data);
    return response.data;
  } catch (error) {
    console.error('Error triggering scale:', error.response?.data || error.message);
  }
}

// Example usage with active test device
triggerScaleReading(
  'flap-weight and height sensor-yftb',
  'PATIENT-1042',
  'John Doe',
  'https://myclinic.com/api/webhooks/scale'
);
```

### C. Python Example
```python
import requests

FLAPMAIN_HOST = "https://main.esainnovation.com"

def trigger_scale_measurement(device_id, external_user_id, user_name, callback_url=None):
    url = f"{FLAPMAIN_HOST}/api/v1/devices/{device_id}/trigger"
    payload = {
        "device_id": device_id,
        "external_user_id": external_user_id,
        "user_name": user_name,
        "callback_url": callback_url
    }
    
    response = requests.post(url, json=payload)
    if response.status_code == 200:
        print("Scale Triggered:", response.json())
        return response.json()
        
    print("Trigger Error:", response.status_code, response.text)
    return None

# Example usage with active test device
trigger_scale_measurement("flap-weight and height sensor-yftb", "PATIENT-1042", "John Doe", "https://myclinic.com/api/webhooks/scale")
```

---

## 8. Summary of Webhook Event Payloads

```json
{
  "event": "scale.measurement_completed",
  "session_id": "trig_1723600000000",
  "device_id": "flap-weight and height sensor-yftb",
  "external_user_id": "PATIENT-1042",
  "user_name": "John Doe",
  "reading": {
    "weight_kg": 72.5,
    "height_cm": 175.0,
    "bmi": 23.67
  },
  "timestamp": "2026-08-14T16:15:20.000Z"
}
```
