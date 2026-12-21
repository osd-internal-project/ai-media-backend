-- MiniMax-H3 (Huawei Cloud MaaS) → generation type `video`, send_config.type 'minimaxh3'
-- ต้องตรงกับ worker video.service.ts (payloadBuilders) และ frontend model-registry.ts / video-form-renderer.tsx
--
-- ยิงผ่าน LLM gateway (key ของ org) เหมือน Seedance — ฝั่ง gateway ต้องมี route MiniMax-H3 → Huawei MaaS
-- และ MiniMax-H3 ต้องอยู่ใน model allowlist ของ key แต่ละ org
-- worker อ่านผลได้ทั้งแบบดิบของ Huawei (task_id / content.result_url / usage วินาที) และแบบที่ gateway แปลงเป็น BytePlus
--
-- ใส่ไว้แบบปิด (is_active=false) — เปิดหลังยิงผ่าน gateway ได้แล้ว:
--   UPDATE master_model_type SET is_active = true, updated_at = now() WHERE model_type = 'MiniMax-H3' AND type = 'video';
--   แล้วเพิ่ม id ของ 2 row นี้ใน allowedModelIds ของแพ็กเกจ/org ที่จะให้ใช้ (ถ้าแพ็กเกจจำกัดโมเดล)
-- ถ้า gateway รองรับ callback: send_config = jsonb_set(send_config, '{callback}', 'true')
-- worker/gateway ต้องออกเน็ตไป host ของ result_url ได้: aigc-temp-h3.obs.cn-southwest-2.myhuaweicloud.com (จากการยิงทดสอบ)
--
-- ราคา (https://support.huaweicloud.com/intl/en-us/price-maas/price-maas-0003.html):
--   output $0.08/s · input video $0.08/s · input image $0.04/รูป (5 รูปแรกฟรี) · audio input ฟรี
-- creditFormula: 1 credit = $0.000864 → 1157.41 credit/USD (ฐานเดียวกับ Seedance 1.5 / Seed Audio)
--   token = วินาทีที่คิดเงิน (output + input video)
--   - ตอน hold (core): tokenFormula จาก body — วิดีโอ ref ที่ไม่รู้ความยาวคิด 15s กันขาด
--   - ตอนจบ (worker): usage.output_seconds + usage.input_seconds จาก Huawei (normalizeProviderVideo) แล้วคืนส่วนต่าง
--   ตัวอย่าง: T2V 5s = 463 · 10s = 926 · 15s = 1389 · doc example (6 รูป + vdo 3s + out 5s = $0.68) = 788
INSERT INTO master_model_type
  (name, model_type, type, description, is_default, is_active,
   send_api, task_poll_api, task_poll_sec, send_config, model_details, updated_at)
SELECT 'MiniMax H3', 'MiniMax-H3', 'video', mode, false, false,
       'https://llmgateway.osd.co.th/api/v1/videos',
       'https://llmgateway.osd.co.th/api/v1/videos',
       10,
       '{
          "type": "minimaxh3",
          "configType": "application/json",
          "authorization": "",
          "callback": false,
          "pollEverySec": 15,
          "responseFormat": "flat",
          "aigcWatermark": false,
          "resolutions": ["768P"],
          "duration": { "min": 4, "max": 15 }
        }'::jsonb,
       '{
          "status": "Activated",
          "modelId": "MiniMax-H3",
          "calculationType": "USE_TOKEN",
          "tokenFormula": "(body.duration || 0) + (body.files || []).filter((f) => f.type === ''video'').reduce((s, f) => s + (f.duration || 15), 0)",
          "creditFormula": "ceil(token * 0.08 * 1157.41 + max(0, (body.files || []).filter((f) => f.type === ''image'').length + (body.image || []).filter(Boolean).length - 5) * 0.04 * 1157.41)",
          "pricing": { "unit": "USD/second", "outputVideo": 0.08, "inputVideo": 0.08, "inputImage": 0.04, "freeInputImages": 5, "inputAudio": 0 },
          "modalities": { "input": ["text", "image", "video", "audio"], "output": ["video", "audio"] },
          "limitations": {
            "resolutions": ["768P"], "fps": 24,
            "ratios": ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
            "duration": { "min": 4, "max": 15 },
            "maxPromptChars": 7000,
            "maxReferenceImages": 9, "maxReferenceVideos": 3, "maxReferenceAudios": 3,
            "maxReferenceVideoTotalSec": 15, "maxReferenceAudioTotalSec": 15,
            "framesAndReferencesExclusive": true
          },
          "description": "Video with native 32 kHz stereo audio — text, first/last frame or multimodal reference"
        }'::jsonb,
       now()
  FROM (VALUES ('text-to-video'), ('image-to-video')) AS m(mode)
 WHERE NOT EXISTS (
   SELECT 1 FROM master_model_type WHERE model_type = 'MiniMax-H3' AND type = 'video'
 );
