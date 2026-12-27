-- One sign-in on one device, so that signing out or changing a password can
-- end access tokens already handed out. Existing sign-ins get theirs at their
-- next refresh.
ALTER TABLE "refresh_tokens" ADD COLUMN "session_id" TEXT;
ALTER TABLE "platform_refresh_tokens" ADD COLUMN "session_id" TEXT;
