# Razorpay Live Setup — Handoff Checkpoint

Date: 2026-12-16

## User-confirmed progress
- User reports Razorpay KYC is complete.
- User submitted the Statistics Lover website: https://statistics-lover.vercel.app
- Razorpay dashboard screenshot showed the website being scanned. The screen stated scanning usually takes 3–5 minutes and verification may take 24–48 hours. Final website approval status was not yet confirmed.
- User reports Razorpay granted API key access for https://statistics-lover.vercel.app.
- User confirmed the Live Mode option is available.
- User reports Live API keys have been generated.

## Remaining work — resume at Step 4
1. Add/update Supabase Edge Function secrets securely:
   - RAZORPAY_KEY_ID = Live Key ID
   - RAZORPAY_KEY_SECRET = Live Key Secret
2. Never request or store the Key Secret in chat or in this repository. User should enter it directly in Supabase Dashboard.
3. Confirm production webhook configuration and matching RAZORPAY_WEBHOOK_SECRET.
4. Verify the live integration and payment lifecycle without exposing credentials.
5. Keep commerce_razorpay_enabled = false until readiness checks pass and the user explicitly approves enabling live payments.

## Current known backend state
- Supabase project: wjsudutyvsssfhrdqvbr (Statistics Lover Dev).
- Edge Function razorpay-checkout is ACTIVE (version 16), verify_jwt=true.
- Edge Function razorpay-webhook is ACTIVE (version 11), verify_jwt=false; webhook validates Razorpay HMAC signature.
- app_settings.commerce_razorpay_enabled was last checked as false.
- Do not change this setting or initiate a real charge without explicit user approval.

## Pause point
The user asked to stop and continue later. No live credentials have been added to Supabase yet. Resume by guiding the user through adding the two Live API secrets directly in Supabase Dashboard → Edge Functions → Secrets, one step at a time.
