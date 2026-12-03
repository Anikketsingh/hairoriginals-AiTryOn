-- ============================================================
-- Marketing attribution + cohort funnel report
-- ============================================================
-- Until now the visitor's UTM / click-id attribution lived only in the
-- first-party `ho_attr` cookie (lib/attribution.ts) and was forwarded to the
-- CRM webhook — nothing in our own database said which campaign a visitor,
-- sign-in or lead came from. This migration:
--
--   1. Stores attribution on device_sessions (one row per browser/device):
--        first_touch  — mirror of the ho_attr cookie (first touch, with the
--                       paid-upgrade and partner-QR overrides from
--                       lib/attribution.ts#shouldReplace). Same value the
--                       CRM receives, so both systems agree.
--        last_touch   — most recent non-direct arrival (ho_attr_last cookie).
--      Written by lib/attribution-store.ts on session/status/generate/sign-in.
--
--   2. Backfills first_touch for past sessions from the CRM outbox
--      (integration_events lead.created / lead.updated payloads carry the
--      cookie's attribution + sessionId since mid-August 2026). Only sessions
--      that became a lead can be recovered; those rows are tagged
--      "backfilled": true so the report can say so.
--
--   3. marketing_channel(): classifies a touch into a channel (paid social,
--      organic search, partner salon, standee, …). Done at query time, so
--      changing the rules re-classifies history without a data migration.
--
--   4. marketing_report(): one RPC returning the whole cohort report as JSON
--      (funnel totals, grouped breakdown, daily trend, timing, products,
--      data coverage). Service-role only.
-- ============================================================

-- ── 1. Columns ───────────────────────────────────────────────
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS first_touch    JSONB;
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS last_touch     JSONB;
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS first_touch_at TIMESTAMPTZ;
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS last_touch_at  TIMESTAMPTZ;

-- Cohort window scans device_sessions by first_seen.
CREATE INDEX IF NOT EXISTS idx_device_sessions_first_seen ON device_sessions(first_seen);
-- Per-session rollups in marketing_report().
CREATE INDEX IF NOT EXISTS idx_generations_session_completed
  ON generations(session_id) WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_analytics_events_session_name
  ON analytics_events(session_id, event_name);

-- ── 2. Backfill from the CRM outbox ──────────────────────────
-- Latest payload per session: the cookie can only be upgraded over time
-- (direct → paid, anything → partner QR), so the latest value is the one the
-- live sync would have stored.
WITH src AS (
  SELECT DISTINCT ON (ie.payload->>'sessionId')
         (ie.payload->>'sessionId')::uuid AS session_id,
         ie.payload->'attribution'        AS attr
  FROM integration_events ie
  WHERE ie.event_type IN ('lead.created', 'lead.updated')
    AND jsonb_typeof(ie.payload->'attribution') = 'object'
    AND ie.payload->>'sessionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ORDER BY ie.payload->>'sessionId', ie.created_at DESC
)
UPDATE device_sessions ds
SET first_touch    = src.attr || '{"backfilled": true}'::jsonb,
    first_touch_at = CASE WHEN src.attr->>'landed_at' ~ '^\d{4}-\d{2}-\d{2}T'
                          THEN (src.attr->>'landed_at')::timestamptz END
FROM src
WHERE ds.id = src.session_id
  AND ds.first_touch IS NULL;

-- ── 3. Channel classification ────────────────────────────────
-- Hostname of a URL, lower-cased, without "www.". NULL for junk.
CREATE OR REPLACE FUNCTION marketing_host(url TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT NULLIF(
    regexp_replace(lower(substring(url FROM '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#:]+)')), '^www\.', ''),
    ''
  )
$$;

-- Channel keys (labels live in the admin UI):
--   standee, partner, paid_search, paid_social, paid_other, organic_social,
--   organic_search, email, messaging, influencer, referral, offline,
--   brand_site, other_campaign, direct, not_tracked
CREATE OR REPLACE FUNCTION marketing_channel(attr JSONB, p_kiosk_id UUID)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  src   TEXT := lower(coalesce(attr->>'utm_source', ''));
  med   TEXT := lower(coalesce(attr->>'utm_medium', ''));
  camp  TEXT := coalesce(attr->>'utm_campaign', '');
  ref   TEXT := marketing_host(attr->>'referrer');
  land  TEXT := marketing_host(attr->>'landing_url');
  has_ad BOOLEAN := coalesce(attr->>'ad_id', '') <> '' OR coalesce(attr->>'adset_id', '') <> ''
                    OR coalesce(attr->>'campaign_id', '') <> '';
  -- utm_source tokens (Meta's {{site_source_name}} yields fb / ig / an / msg)
  social_src TEXT := '(facebook|instagram|^fb|^ig$|^ig_|^an$|^msg$|meta|twitter|^x$|linkedin|youtube|^yt$|pinterest|snapchat|tiktok|reddit|quora|threads)';
  search_src TEXT := '(google|bing|yahoo|duckduckgo|yandex|baidu|ecosia|adwords|gads)';
  social_host TEXT := '(^|\.)(facebook\.com|fb\.com|fb\.me|instagram\.com|twitter\.com|x\.com|t\.co|linkedin\.com|lnkd\.in|youtube\.com|youtu\.be|pinterest\.[a-z.]+|pin\.it|snapchat\.com|tiktok\.com|reddit\.com|quora\.com|threads\.net)$';
  search_host TEXT := '(^|\.)(google\.[a-z.]+|bing\.com|yahoo\.[a-z.]+|duckduckgo\.com|yandex\.[a-z.]+|baidu\.com|ecosia\.org)$';
  msg_host    TEXT := '(^|\.)(whatsapp\.com|wa\.me|telegram\.org|t\.me)$';
BEGIN
  IF p_kiosk_id IS NOT NULL THEN RETURN 'standee'; END IF;
  IF attr IS NULL THEN RETURN 'not_tracked'; END IF;

  -- HO Connect partner salon QR / link (lib/attribution.ts PARTNER_UTM_SOURCE)
  IF src = 'ho_connect' THEN RETURN 'partner'; END IF;

  -- Ad-platform click ids are unambiguous
  IF coalesce(attr->>'gclid', '') <> '' OR coalesce(attr->>'msclkid', '') <> '' THEN RETURN 'paid_search'; END IF;
  IF coalesce(attr->>'ttclid', '') <> '' THEN RETURN 'paid_social'; END IF;

  -- Tagged campaign link
  IF src <> '' OR med <> '' OR camp <> '' THEN
    IF med ~ '^(cpc|ppc|paid|paid[ _-]?search|sem|ads?|cpm|cpv|cpa|paid[ _-]?social|paidsocial|social[ _-]?paid|display)$' OR has_ad THEN
      IF src ~ search_src AND med !~ 'social' THEN RETURN 'paid_search'; END IF;
      IF src ~ social_src OR med ~ 'social' OR has_ad THEN RETURN 'paid_social'; END IF;
      RETURN 'paid_other';
    END IF;
    IF med ~ 'influenc' OR src ~ 'influenc' THEN RETURN 'influencer'; END IF;
    IF med ~ '(e-?mail|newsletter)' THEN RETURN 'email'; END IF;
    IF med ~ '(sms|whatsapp|^wa$|push|messag)' OR src ~ '(whatsapp|^wa$|sms)' THEN RETURN 'messaging'; END IF;
    IF med ~ '(qr|print|offline|poster|flyer|standee|packag|store|event)' THEN RETURN 'offline'; END IF;
    IF med ~ '(affiliate|referral|partner)' THEN RETURN 'referral'; END IF;
    IF med ~ 'social' OR src ~ social_src THEN RETURN 'organic_social'; END IF;
    IF src ~ search_src THEN RETURN 'organic_search'; END IF;
    RETURN 'other_campaign';
  END IF;

  -- Untagged: classify by referrer
  IF ref IS NULL OR ref = land THEN
    -- Facebook/Instagram in-app browsers often strip the referrer but keep fbclid
    IF coalesce(attr->>'fbclid', '') <> '' THEN RETURN 'organic_social'; END IF;
    RETURN 'direct';
  END IF;
  IF ref ~ msg_host THEN RETURN 'messaging'; END IF;
  IF ref ~ '^(mail|outlook|inbox)\.' THEN RETURN 'email'; END IF;
  IF ref ~ search_host THEN RETURN 'organic_search'; END IF;
  IF ref ~ social_host THEN RETURN 'organic_social'; END IF;
  IF ref ~ '(^|\.)hairoriginals\.com$' THEN RETURN 'brand_site'; END IF;
  RETURN 'referral';
END;
$$;

-- ── 4. Cohort report ─────────────────────────────────────────
-- Cohort = device sessions whose first_seen falls in [p_from, p_to]. Every
-- later stage is "how many of THOSE visitors went on to …", whenever it
-- happened, so every rate is a true percentage of the same people.
--
-- p_model   'first' | 'last'           which touch credits the visit
-- p_group   dimension for rows/trend   (see the CASE below)
-- p_filters {"<dimension>": "<value>"} drill-down; "(none)" matches empty
-- p_tz      reporting timezone for the daily trend buckets
-- p_limit   max breakdown rows returned (row_count always gives the total)
CREATE OR REPLACE FUNCTION marketing_report(
  p_from    TIMESTAMPTZ DEFAULT NULL,
  p_to      TIMESTAMPTZ DEFAULT NULL,
  p_model   TEXT        DEFAULT 'first',
  p_group   TEXT        DEFAULT 'channel',
  p_filters JSONB       DEFAULT '{}'::jsonb,
  p_tz      TEXT        DEFAULT 'Asia/Kolkata',
  p_limit   INT         DEFAULT 300
)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public
AS $$
WITH
s AS (
  SELECT ds.id, ds.first_seen, ds.user_id, ds.kiosk_id, ds.first_touch,
         CASE WHEN p_model = 'last' THEN coalesce(ds.last_touch, ds.first_touch)
              ELSE ds.first_touch END AS a
  FROM device_sessions ds
  WHERE (p_from IS NULL OR ds.first_seen >= p_from)
    AND (p_to   IS NULL OR ds.first_seen <= p_to)
),
d AS (
  SELECT s.id, s.first_seen, s.user_id,
         s.first_touch IS NULL AND s.kiosk_id IS NULL            AS untracked, -- standees are attributed by kiosk_id
         coalesce((s.first_touch->>'backfilled')::boolean, false) AS backfilled,
         marketing_channel(s.a, s.kiosk_id)                                  AS channel,
         coalesce(NULLIF(lower(btrim(s.a->>'utm_source')), ''), '(none)')    AS source,
         coalesce(NULLIF(lower(btrim(s.a->>'utm_medium')), ''), '(none)')    AS medium,
         coalesce(NULLIF(btrim(s.a->>'utm_campaign'), ''), '(none)')         AS campaign,
         coalesce(NULLIF(btrim(s.a->>'utm_content'), ''), '(none)')          AS content,
         coalesce(NULLIF(btrim(s.a->>'utm_term'), ''), '(none)')             AS term,
         coalesce(NULLIF(btrim(s.a->>'campaign_id'), ''), '(none)')          AS campaign_id,
         coalesce(NULLIF(btrim(s.a->>'adset_id'), ''), '(none)')             AS adset_id,
         coalesce(NULLIF(btrim(s.a->>'ad_id'), ''), '(none)')                AS ad_id,
         coalesce(NULLIF(s.a->>'landing_path', ''), '(none)')                AS landing_path,
         coalesce(marketing_host(s.a->>'referrer'), '(none)')                AS referrer,
         coalesce(k.name || coalesce(' · ' || NULLIF(k.location, ''), ''), '(none)') AS kiosk
  FROM s
  LEFT JOIN kiosks k ON k.id = s.kiosk_id
),
x AS (
  SELECT d.* FROM d
  WHERE (NOT p_filters ? 'channel'      OR d.channel      = p_filters->>'channel')
    AND (NOT p_filters ? 'source'       OR d.source       = p_filters->>'source')
    AND (NOT p_filters ? 'medium'       OR d.medium       = p_filters->>'medium')
    AND (NOT p_filters ? 'campaign'     OR d.campaign     = p_filters->>'campaign')
    AND (NOT p_filters ? 'content'      OR d.content      = p_filters->>'content')
    AND (NOT p_filters ? 'term'         OR d.term         = p_filters->>'term')
    AND (NOT p_filters ? 'campaign_id'  OR d.campaign_id  = p_filters->>'campaign_id')
    AND (NOT p_filters ? 'adset_id'     OR d.adset_id     = p_filters->>'adset_id')
    AND (NOT p_filters ? 'ad_id'        OR d.ad_id        = p_filters->>'ad_id')
    AND (NOT p_filters ? 'landing_path' OR d.landing_path = p_filters->>'landing_path')
    AND (NOT p_filters ? 'referrer'     OR d.referrer     = p_filters->>'referrer')
    AND (NOT p_filters ? 'kiosk'        OR d.kiosk        = p_filters->>'kiosk')
),
gen AS (
  SELECT g.session_id, count(*) AS tryons, min(g.created_at) AS first_at, max(g.created_at) AS last_at
  FROM generations g
  WHERE g.status = 'completed' AND g.session_id IN (SELECT id FROM x)
  GROUP BY g.session_id
),
ev AS (
  SELECT e.session_id,
         min(e.created_at) FILTER (WHERE e.event_name = 'login_completed') AS signed_in_at,
         bool_or(
              e.event_name IN ('home_trial_clicked', 'shop_this_look_clicked', 'kiosk_contact_captured')
           OR (e.event_name = 'gate_shown'   AND e.properties->>'gate'   = 'agent')
           OR (e.event_name = 'lead_created' AND e.properties->>'source' IN ('talk_to_expert', 'agent_gate'))
         ) AS intent
  FROM analytics_events e
  WHERE e.session_id IN (SELECT id FROM x)
    AND e.event_name IN ('login_completed', 'home_trial_clicked', 'shop_this_look_clicked',
                         'kiosk_contact_captured', 'gate_shown', 'lead_created')
  GROUP BY e.session_id
),
-- Best CRM status for the visitor's lead (matched by session, or by the
-- signed-in user when the lead was opened from another device).
-- rank: new 0, lost 1, contacted 2, qualified 3, converted 4
lead_by_session AS (
  SELECT l.session_id AS id,
         max(CASE l.status WHEN 'converted' THEN 4 WHEN 'qualified' THEN 3
                           WHEN 'contacted' THEN 2 WHEN 'lost' THEN 1 ELSE 0 END) AS r
  FROM leads l WHERE l.session_id IN (SELECT id FROM x)
  GROUP BY l.session_id
),
lead_by_user AS (
  SELECT l.user_id AS id,
         max(CASE l.status WHEN 'converted' THEN 4 WHEN 'qualified' THEN 3
                           WHEN 'contacted' THEN 2 WHEN 'lost' THEN 1 ELSE 0 END) AS r
  FROM leads l WHERE l.user_id IN (SELECT user_id FROM x WHERE user_id IS NOT NULL)
  GROUP BY l.user_id
),
f AS (
  SELECT x.*,
         coalesce(gen.tryons, 0)          AS tryons,
         gen.first_at                     AS first_tryon_at,
         gen.last_at                      AS last_tryon_at,
         x.user_id IS NOT NULL            AS signed_in,
         ev.signed_in_at,
         coalesce(ev.intent, false)       AS intent,
         greatest(ls.r, lu.r)             AS lead_rank,
         CASE p_group
           WHEN 'channel'       THEN x.channel
           WHEN 'source'        THEN x.source
           WHEN 'medium'        THEN x.medium
           WHEN 'source_medium' THEN x.source || ' / ' || x.medium
           WHEN 'campaign'      THEN x.campaign
           WHEN 'content'       THEN x.content
           WHEN 'term'          THEN x.term
           WHEN 'campaign_id'   THEN x.campaign_id
           WHEN 'adset_id'      THEN x.adset_id
           WHEN 'ad_id'         THEN x.ad_id
           WHEN 'landing_path'  THEN x.landing_path
           WHEN 'referrer'      THEN x.referrer
           WHEN 'kiosk'         THEN x.kiosk
           WHEN 'partner'       THEN x.campaign || CASE WHEN x.content <> '(none)' THEN ' · ' || x.content ELSE '' END
           ELSE x.channel
         END AS k
  FROM x
  LEFT JOIN gen ON gen.session_id = x.id
  LEFT JOIN ev  ON ev.session_id  = x.id
  LEFT JOIN lead_by_session ls ON ls.id = x.id
  LEFT JOIN lead_by_user    lu ON lu.id = x.user_id
),
grp AS (
  SELECT k,
         count(*)                                           AS visitors,
         count(*) FILTER (WHERE tryons > 0)                 AS tried_on,
         coalesce(sum(tryons), 0)                           AS tryons,
         count(*) FILTER (WHERE signed_in)                  AS signed_in,
         count(*) FILTER (WHERE intent)                     AS intent,
         count(*) FILTER (WHERE lead_rank IS NOT NULL)      AS leads,
         count(*) FILTER (WHERE lead_rank >= 1)             AS contacted,
         count(*) FILTER (WHERE lead_rank >= 3)             AS qualified,
         count(*) FILTER (WHERE lead_rank = 4)              AS converted,
         count(*) FILTER (WHERE lead_rank = 1)              AS lost,
         count(*) FILTER (WHERE backfilled)                 AS backfilled
  FROM f GROUP BY k
),
top_keys AS (
  SELECT k FROM grp ORDER BY visitors DESC, k LIMIT 5
),
trend AS (
  SELECT (f.first_seen AT TIME ZONE p_tz)::date AS day,
         CASE WHEN f.k IN (SELECT k FROM top_keys) THEN f.k ELSE '(other)' END AS k,
         count(*)                            AS visitors,
         count(*) FILTER (WHERE tryons > 0)  AS tried_on,
         count(*) FILTER (WHERE signed_in)   AS signed_in,
         count(*) FILTER (WHERE intent)      AS intent,
         count(*) FILTER (WHERE lead_rank = 4) AS converted
  FROM f GROUP BY 1, 2
),
prod AS (
  SELECT g.product_id,
         count(*)                                   AS tryons,
         count(DISTINCT g.session_id)               AS people,
         count(DISTINCT g.session_id) FILTER (WHERE f.signed_in) AS signed_in,
         count(DISTINCT g.session_id) FILTER (WHERE f.lead_rank = 4) AS converted
  FROM generations g
  JOIN f ON f.id = g.session_id
  WHERE g.status = 'completed' AND g.product_id IS NOT NULL
  GROUP BY g.product_id
  ORDER BY count(DISTINCT g.session_id) DESC
  LIMIT 15
)
SELECT jsonb_build_object(
  'totals', (
    SELECT jsonb_build_object(
      'visitors',   count(*),
      'tried_on',   count(*) FILTER (WHERE tryons > 0),
      'tryons',     coalesce(sum(tryons), 0),
      'signed_in',  count(*) FILTER (WHERE signed_in),
      'intent',     count(*) FILTER (WHERE intent),
      'leads',      count(*) FILTER (WHERE lead_rank IS NOT NULL),
      'contacted',  count(*) FILTER (WHERE lead_rank >= 1),
      'qualified',  count(*) FILTER (WHERE lead_rank >= 3),
      'converted',  count(*) FILTER (WHERE lead_rank = 4),
      'lost',       count(*) FILTER (WHERE lead_rank = 1),
      'tracked',    count(*) FILTER (WHERE NOT untracked AND NOT backfilled),
      'backfilled', count(*) FILTER (WHERE backfilled),
      'untracked',  count(*) FILTER (WHERE untracked)
    ) FROM f
  ),
  'timing', (
    SELECT jsonb_build_object(
      'median_min_to_tryon',
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_tryon_at - first_seen) / 60)
          FILTER (WHERE first_tryon_at IS NOT NULL),
      'median_min_to_signin',
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM signed_in_at - first_seen) / 60)
          FILTER (WHERE signed_in_at IS NOT NULL),
      'median_min_tryon_to_signin',
        percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM signed_in_at - first_tryon_at) / 60)
          FILTER (WHERE signed_in_at IS NOT NULL AND first_tryon_at IS NOT NULL AND signed_in_at >= first_tryon_at),
      'avg_tryons_per_trier',
        avg(tryons) FILTER (WHERE tryons > 0),
      'returned_later',
        count(*) FILTER (WHERE last_tryon_at > first_seen + interval '1 day'),
      'tried_on',
        count(*) FILTER (WHERE tryons > 0)
    ) FROM f
  ),
  'rows', coalesce((
    SELECT jsonb_agg(to_jsonb(r) ORDER BY r.visitors DESC, r.k)
    FROM (SELECT * FROM grp ORDER BY visitors DESC, k LIMIT greatest(1, least(p_limit, 5000))) r
  ), '[]'::jsonb),
  'row_count', (SELECT count(*) FROM grp),
  'trend', coalesce((
    SELECT jsonb_agg(to_jsonb(t) ORDER BY t.day, t.k) FROM trend t
  ), '[]'::jsonb),
  'products', coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'product_id', p.product_id, 'name', pr.name,
             'tryons', p.tryons, 'people', p.people,
             'signed_in', p.signed_in, 'converted', p.converted)
           ORDER BY p.people DESC)
    FROM prod p LEFT JOIN products pr ON pr.id = p.product_id
  ), '[]'::jsonb),
  -- First visitor whose attribution was captured live (not backfilled):
  -- before this date, visitors who never tried on have no campaign data.
  'tracking_since', (
    SELECT min(first_seen) FROM device_sessions
    WHERE first_touch IS NOT NULL AND NOT coalesce((first_touch->>'backfilled')::boolean, false)
  )
)
$$;

-- Customer and lead data: never callable through the public PostgREST API.
REVOKE ALL ON FUNCTION marketing_report(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, JSONB, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION marketing_report(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, JSONB, TEXT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION marketing_channel(JSONB, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION marketing_host(TEXT) TO service_role;
