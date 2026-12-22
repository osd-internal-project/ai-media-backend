import { Prisma } from '@prisma/client';

/** องค์กรทดสอบโหลด (7,036 log วันที่ 14–15/10/2026) — ไม่นับในรายงานเว้นแต่ผู้ใช้เลือกให้รวม */
export const LOAD_TEST_ORGANIZATION_ID = '9c7528af-9803-44a6-befa-f9d651118a7e';

export interface UsageQueryFilter {
  /** ขอบเขตเป็น UTC แบบไม่มี timezone ให้ตรงกับ log.created_at; to ไม่รวมปลาย */
  fromUtc: string;
  toUtc: string;
  organizationIds?: string[];
  userIds?: string[];
  types?: string[];
  statuses?: string[];
  includeLoadTest?: boolean;
}

const inList = (column: Prisma.Sql, values?: string[]): Prisma.Sql =>
  values?.length
    ? Prisma.sql`AND ${column} IN (${Prisma.join(values)})`
    : Prisma.empty;

/** เงื่อนไขช่วงเวลา — ใช้ร่วมกันทุก query ของรายงาน (cast ::text ก่อน เพราะ Postgres เดาชนิด parameter เอง) */
const scope = (filter: UsageQueryFilter): Prisma.Sql => Prisma.sql`
  l.created_at >= (${filter.fromUtc}::text)::timestamp
  AND l.created_at < (${filter.toUtc}::text)::timestamp
  ${
    filter.includeLoadTest
      ? Prisma.empty
      : Prisma.sql`AND p.organization_id <> ${LOAD_TEST_ORGANIZATION_ID}`
  }`;

/** log ทุกงานในช่วง — query เดียวกับ usage-by-org/_scripts/export.sql */
export const usageLogsQuery = (
  filter: UsageQueryFilter,
): Prisma.Sql => Prisma.sql`
  SELECT l.id, l.task_id, l.status, coalesce(lower(l.type_generate), '') AS type,
         coalesce(l.generate_config->>'modelName', '') AS model,
         coalesce(l.resolution, l.generate_config->>'resolution') AS resolution,
         coalesce(l.ratio, l.generate_config->>'ratio') AS ratio,
         l.generate_config->>'width' AS width,
         l.generate_config->>'height' AS height,
         l.generate_config->>'duration' AS duration,
         l.generate_config->>'imageCount' AS image_count_cfg,
         coalesce(l.generate_config->>'generateAudio', l.generate_audio::text) AS generate_audio,
         l.token_used, l.used_credit, l.used_image,
         coalesce(array_length(l.reference_images, 1), 0) AS ref_count,
         to_char((l.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS') AS created_bkk,
         o.organization_id, o.name AS organization,
         u.user_id, u.username, u.fullname, u.email::text AS email,
         l.generate_config->>'inputVideoSec' AS input_video_sec,
         l.generate_config->>'inputVideoSecSource' AS input_video_sec_source,
         CASE WHEN jsonb_typeof(l.generate_config->'referenceFiles') = 'array'
              THEN l.generate_config->'referenceFiles' END AS reference_files,
         rv.audit_videos,
         gl.used_credit AS gallery_used_credit
  FROM log l
  JOIN project p ON p.id = l.project_id
  JOIN organization o ON o.organization_id = p.organization_id
  JOIN users u ON u.user_id = l.user_id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('duration', f->'duration')) AS audit_videos
    FROM (SELECT new_values FROM audit_logs al
          WHERE al.entity_name = 'GenerateVideo' AND al.action = 'CREATE' AND al.entity_id = l.task_id
          ORDER BY al.created_at LIMIT 1) a,
         jsonb_array_elements(
           CASE WHEN jsonb_typeof(a.new_values->'files') = 'array'
                THEN a.new_values->'files' ELSE '[]'::jsonb END) f
    WHERE f->>'type' = 'video'
  ) rv ON lower(l.type_generate) = 'video'
  LEFT JOIN LATERAL (
    SELECT g.used_credit FROM gallery g WHERE g.task_id = l.task_id ORDER BY g.created_at LIMIT 1
  ) gl ON true
  WHERE ${scope(filter)}
    ${inList(Prisma.sql`p.organization_id`, filter.organizationIds)}
    ${inList(Prisma.sql`l.user_id`, filter.userIds)}
    ${inList(Prisma.sql`lower(l.type_generate)`, filter.types)}
    ${inList(Prisma.sql`l.status`, filter.statuses)}
  ORDER BY l.created_at`;

/** ตัวเลือกของตัวกรอง: เฉพาะองค์กร / ผู้ใช้ / โมเดลที่มีงานในช่วงนั้น */
export const usageOptionsQuery = (
  filter: UsageQueryFilter,
): Prisma.Sql => Prisma.sql`
  SELECT DISTINCT o.organization_id, o.name AS organization,
         u.user_id, u.username, u.fullname,
         coalesce(lower(l.type_generate), '') AS type,
         coalesce(l.generate_config->>'modelName', '') AS model
  FROM log l
  JOIN project p ON p.id = l.project_id
  JOIN organization o ON o.organization_id = p.organization_id
  JOIN users u ON u.user_id = l.user_id
  WHERE ${scope(filter)}`;
