// Analytics are switched off: VORP doesn't send usage data to any third
// party (see the Privacy page). These functions stay so existing call sites
// keep compiling, but they do nothing. If analytics ever come back, they
// must be first-party and opt-in, and the Privacy page must say so.

export function initAnalytics(): void {}

export function identifyUser(_userId: string, _props?: Record<string, unknown>): void {}

export function resetAnalytics(): void {}

export function track(_event: AnalyticsEvent, _props?: Record<string, unknown>): void {}

/**
 * Core event vocabulary — keep it small and stable so funnels don't drift.
 * When you need a new event, add it here and in the docs.
 */
export type AnalyticsEvent =
  | "app_launched"
  | "user_signed_up"
  | "user_signed_in"
  | "user_signed_out"
  | "send_initiated"
  | "send_completed"
  | "send_failed"
  | "receive_initiated"
  | "receive_completed"
  | "receive_failed"
  | "drop_link_created"
  | "drop_link_opened"           // viral: someone opens a /v/:code
  | "drop_link_download_started"
  | "drop_link_download_completed"
  | "viral_invite_signup"        // viral: landed via /v/:code AND signed up
  | "friend_request_sent"
  | "friend_request_accepted"
  | "invite_copied"              // viral: copied the /add/<username> invite from empty Connections
  | "bridge_skill_installed"     // agent bridge: /vorp Claude skill installed from Settings
  | "bridge_plugin_installed"    // agent bridge: Claude plugin installed from Settings
  | "webrtc_used_direct"         // transport: host / srflx / prflx
  | "webrtc_used_relay"           // transport: relay (TURN)
  | "webrtc_connect_failed"
  | "send_queued_outbox"          // recipient offline → parked in local outbox
  | "password_reset";              // user reset password via email OTP
