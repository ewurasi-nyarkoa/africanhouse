import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.110.8';
import { campaignEmail } from '../_shared/email-templates.ts';
import { authorizeAdmin } from '../_shared/admin-auth.ts';
import { ResendError, sendResendEmail } from '../_shared/resend.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const BATCH_SIZE = 50;
const SITE_URL   = 'https://afriloomfabrics.com';

// Mask email to protect PII in logs: user@example.com → u***@example.com
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  try {
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    console.log('[send-campaign] function reached');

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const anonKey     = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceKey  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const resendKey   = Deno.env.get('RESEND_API_KEY');

    console.log('[send-campaign] env check — SUPABASE_URL:', !!supabaseUrl, '| ANON_KEY:', !!anonKey, '| SERVICE_KEY:', !!serviceKey, '| RESEND_KEY:', !!resendKey);

    if (!supabaseUrl || !anonKey || !serviceKey) return json({ error: 'Supabase is not configured' }, 500);
    if (!resendKey) return json({ error: 'Email service not configured' }, 500);

    const authorization = await authorizeAdmin(req.headers.get('authorization'), accessToken => {
      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      return {
        verifyUser: async () => {
          const { data, error } = await userClient.auth.getUser(accessToken);
          return { userId: data.user?.id ?? null, error };
        },
        checkAdmin: async () => {
          const { data, error } = await userClient.rpc('is_admin');
          return { isAdmin: data === true, error };
        },
      };
    });

    console.log('[send-campaign] authorization:', authorization.ok ? `OK (userId: ${(authorization as any).userId})` : `FAILED — status ${(authorization as any).status}: ${(authorization as any).message}`);
    if (!authorization.ok) return json({ error: authorization.message }, authorization.status);

    const body = await req.json();
    const campaignId = body?.campaignId;
    const isTest     = Object.hasOwn(body ?? {}, 'testEmail');
    const isRecover  = body?.recover === true;

    console.log('[send-campaign] request body — campaignId:', campaignId, '| isTest:', isTest, '| isRecover:', isRecover);

    if ((typeof campaignId !== 'number' && typeof campaignId !== 'string') || String(campaignId).length === 0) {
      console.error('[send-campaign] missing or invalid campaignId');
      return json({ error: 'campaignId is required' }, 400);
    }

    const db = createClient(supabaseUrl, serviceKey);

    const { data: campaign, error: campErr } = await db
      .from('email_campaigns')
      .select('*')
      .eq('id', campaignId)
      .single();

    console.log('[send-campaign] campaign fetch — found:', !!campaign, '| error:', campErr?.message ?? null);
    if (campaign) {
      console.log('[send-campaign] campaign — id:', campaign.id, '| name:', campaign.name, '| status:', campaign.status, '| total_eligible:', campaign.total_eligible, '| recipients_snapshotted_at:', campaign.recipients_snapshotted_at ?? null);
    }

    if (campErr || !campaign) return json({ error: 'Campaign not found' }, 404);

    // ── RECOVER ──────────────────────────────────────────────────────────────
    if (isRecover) {
      console.log('[send-campaign] mode: recover — checking recoverability, current status:', campaign.status);

      const nonRecoverable = ['draft', 'scheduled', 'sent'];
      if (nonRecoverable.includes(campaign.status)) {
        console.warn('[send-campaign] recover rejected — status is not recoverable:', campaign.status);
        return json({ error: `Campaign cannot be recovered from status: ${campaign.status}` }, 400);
      }

      // Reset exhausted/stuck delivery rows so they can be re-claimed.
      // attempt_count >= 3 makes rows permanently unclaimable — recovery must reset them.
      // Also reset any rows still marked 'sending' from a previous stale lease.
      console.log('[send-campaign] recover — resetting delivery rows…');
      const { error: resetErr } = await db
        .from('email_deliveries')
        .update({
          attempt_count:    0,
          status:           'pending',
          last_error:       null,
          lease_token:      null,
          lease_expires_at: null,
          updated_at:       new Date().toISOString(),
        })
        .eq('delivery_kind', 'campaign')
        .eq('campaign_id', String(campaign.id))
        .in('status', ['failed', 'sending', 'pending']);

      console.log('[send-campaign] recover delivery reset — error:', resetErr?.message ?? null);
      if (resetErr) return json({ error: `Delivery reset failed: ${resetErr.message}` }, 500);

      // Count rows after reset to determine the correct campaign status.
      const { data: countRows, error: countErr } = await db
        .from('email_deliveries')
        .select('status')
        .eq('delivery_kind', 'campaign')
        .eq('campaign_id', String(campaign.id));

      console.log('[send-campaign] recover stats query — rows:', countRows?.length ?? 0, '| error:', countErr?.message ?? null);
      if (countErr) return json({ error: `Stats query failed: ${countErr.message}` }, 500);

      const rows = countRows ?? [];
      const total     = rows.length;
      const sentCount = rows.filter((r: any) => r.status === 'sent' || r.status === 'delivered').length;
      const failCount = rows.filter((r: any) => r.status === 'failed' || r.status === 'bounced').length;
      const pendCount = rows.filter((r: any) => r.status === 'pending' || r.status === 'sending').length;
      const skipCount = rows.filter((r: any) => r.status === 'skipped').length;

      // After reset all previously-failed rows are now 'pending', so pendCount will be > 0
      // unless every row was already sent. Set status to 'failed' so claim_email_campaign
      // can re-claim it (it accepts 'failed' status for re-claiming).
      const resolvedStatus = sentCount === total && total > 0 ? 'sent'
        : sentCount > 0 ? 'partially_failed'
        : 'failed';

      console.log('[send-campaign] recover computed — total:', total, '| sent:', sentCount, '| pending after reset:', pendCount, '| resolved campaign status:', resolvedStatus);

      // Use the RPC to update the campaign — it runs as SECURITY DEFINER and bypasses
      // the guard_email_campaign_updates trigger that blocks direct client updates.
      // We re-use claim_email_campaign in a no-op way by first setting status to 'failed'
      // via a raw SQL function call, then letting the next Send re-claim it normally.
      // Since we can't call arbitrary SQL, we update via the service-role client which
      // should satisfy auth.role() = 'service_role' inside the trigger.
      const { error: updateErr } = await db
        .from('email_campaigns')
        .update({
          status:           resolvedStatus,
          total_eligible:   total,
          sent_count:       sentCount,
          failed_count:     failCount,
          pending_count:    pendCount,
          skipped_count:    skipCount,
          last_error:       null,
          claim_token:      null,
          lease_expires_at: null,
        })
        .eq('id', campaign.id);

      console.log('[send-campaign] recover campaign update — status:', resolvedStatus, '| error:', updateErr?.message ?? null);
      if (updateErr) {
        console.error('[send-campaign] recover update blocked — trigger may be firing. Error:', updateErr.message);
        return json({ error: `Recover update failed: ${updateErr.message}` }, 500);
      }

      return json({
        recovered:       true,
        campaign_status: resolvedStatus,
        sent_count:      sentCount,
        failed_count:    failCount,
        pending_count:   pendCount,
        total_eligible:  total,
      });
    }

    // ── TEST SEND ─────────────────────────────────────────────────────────────
    if (isTest) {
      const testEmail = typeof body.testEmail === 'string' ? body.testEmail.trim() : '';
      console.log('[send-campaign] mode: test — recipient:', maskEmail(testEmail));
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testEmail) || testEmail.length > 254) {
        console.error('[send-campaign] test email address invalid');
        return json({ error: 'A valid test email address is required' }, 400);
      }
      const html = campaignEmail(campaign.subject, campaign.body_html, 'Test', '#');
      console.log('[send-campaign] sending test email via Resend…');
      const result = await sendResendEmail(resendKey, {
        to: testEmail,
        subject: campaign.subject,
        html,
        idempotencyKey: `campaign-test:${campaign.id}:${crypto.randomUUID()}`,
      });
      console.log('[send-campaign] test email accepted — messageId:', result.messageId, '| attempts:', result.attempts);
      return json({ success: true, test: true, messageId: result.messageId });
    }

    // ── FULL SEND ─────────────────────────────────────────────────────────────
    console.log('[send-campaign] mode: send — current campaign status:', campaign.status);
    if (campaign.status === 'sent') {
      console.warn('[send-campaign] send rejected — campaign already sent');
      return json({ error: 'Campaign already sent' }, 409);
    }

    console.log('[send-campaign] claiming campaign…');
    const { data: claimData, error: claimError } = await db.rpc('claim_email_campaign', {
      p_campaign_id: String(campaign.id),
      p_lease_seconds: 300,
    });
    console.log('[send-campaign] claim_email_campaign — error:', claimError?.message ?? null, '| raw result:', claimData ?? null);

    if (claimError) {
      console.error('[send-campaign] campaign claim RPC error:', claimError.message);
      return json({ error: 'Could not claim campaign' }, 500);
    }
    const claim = Array.isArray(claimData) ? claimData[0] : null;
    console.log('[send-campaign] claim result — claimed:', claim?.claimed, '| has_token:', !!claim?.claim_token, '| total_eligible:', claim?.total_eligible ?? 0);

    if (!claim?.claimed || !claim.claim_token) {
      console.warn('[send-campaign] campaign could not be claimed — already processing or not retryable');
      return json({ error: 'Campaign is already being processed or cannot be retried' }, 409);
    }
    const claimToken = claim.claim_token as string;

    let batchNumber = 0;
    let totalProcessed = 0;

    while (true) {
      const { data: renewed, error: renewError } = await db.rpc('renew_email_campaign_claim', {
        p_campaign_id:   String(campaign.id),
        p_claim_token:   claimToken,
        p_lease_seconds: 300,
      });
      console.log(`[send-campaign] lease renewal — ok: ${renewed === true}`, renewError ? `| error: ${renewError.message}` : '');
      if (renewError || renewed !== true) {
        console.error('[send-campaign] lease renewal failed — aborting');
        return json({ error: 'Campaign processing lease was lost' }, 409);
      }

      console.log(`[send-campaign] claiming batch ${++batchNumber} (size: ${BATCH_SIZE})…`);
      const { data: deliveries, error: deliveryClaimError } = await db.rpc('claim_email_campaign_deliveries', {
        p_campaign_id: String(campaign.id),
        p_claim_token: claimToken,
        p_limit: BATCH_SIZE,
        p_lease_seconds: 180,
      });
      console.log(`[send-campaign] batch ${batchNumber} — claimed: ${deliveries?.length ?? 0} deliveries | error: ${deliveryClaimError?.message ?? null}`);

      if (deliveryClaimError) {
        console.error('[send-campaign] delivery claim RPC error:', deliveryClaimError.message);
        return json({ error: 'Could not claim campaign recipients' }, 500);
      }
      if (!deliveries?.length) {
        console.log(`[send-campaign] no more deliveries to process — total processed: ${totalProcessed}`);
        break;
      }

      let persistenceFailure = false;
      try {
        await Promise.all(deliveries.map(async (delivery: any) => {
        const safeId = delivery.delivery_id ?? 'unknown';
        const maskedEmail = delivery.recipient_email ? maskEmail(delivery.recipient_email) : '(no email)';

        const { data: attemptCount, error: attemptError } = await db.rpc('begin_email_delivery_attempt', {
          p_delivery_id: delivery.delivery_id,
          p_claim_token: claimToken,
        });
        if (attemptError) {
          persistenceFailure = true;
          console.error(`[send-campaign] begin_email_delivery_attempt failed — delivery_id: ${safeId} | error: ${attemptError.message}`);
          return;
        }
        console.log(`[send-campaign] delivery ${safeId} (${maskedEmail}) — attempt_count from RPC: ${attemptCount}`);

        if (!attemptCount) {
          console.log(`[send-campaign] delivery ${safeId} — subscriber no longer consented, marking skipped`);
          const { error } = await db.from('email_deliveries').update({
            status: 'skipped',
            last_error: 'Subscriber is no longer actively consented',
            lease_token: null,
            lease_expires_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', delivery.delivery_id).eq('lease_token', claimToken);
          if (error) {
            persistenceFailure = true;
            console.error(`[send-campaign] skipped-update failed — delivery_id: ${safeId} | error: ${error.message}`);
          }
          return;
        }

        const { data: subscriber, error: subscriberError } = await db
          .from('subscribers')
          .select('id')
          .eq('id', delivery.subscriber_id)
          .eq('email', delivery.recipient_email)
          .eq('status', 'active')
          .eq('marketing_consent', true)
          .eq('unsubscribe_token', delivery.unsubscribe_token)
          .not('marketing_consent_at', 'is', null)
          .not('marketing_consent_source', 'is', null)
          .not('marketing_consent_version', 'is', null)
          .not('marketing_consent_text', 'is', null)
          .maybeSingle();

        console.log(`[send-campaign] delivery ${safeId} — consent recheck: found=${!!subscriber} | error: ${subscriberError?.message ?? null}`);

        if (subscriberError) {
          persistenceFailure = true;
          console.error(`[send-campaign] consent recheck error — delivery_id: ${safeId} | error: ${subscriberError.message}`);
          return;
        }
        if (!subscriber) {
          console.log(`[send-campaign] delivery ${safeId} — consent recheck failed, marking skipped`);
          const { error } = await db.from('email_deliveries').update({
            status: 'skipped',
            last_error: 'Subscriber is no longer actively consented',
            lease_token: null,
            lease_expires_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', delivery.delivery_id).eq('lease_token', claimToken);
          if (error) {
            persistenceFailure = true;
            console.error(`[send-campaign] skipped-update failed — delivery_id: ${safeId} | error: ${error.message}`);
          }
          return;
        }

        const unsubscribeUrl = new URL('/unsubscribe', SITE_URL);
        unsubscribeUrl.searchParams.set('token', delivery.unsubscribe_token ?? '');
        const html = campaignEmail(campaign.subject, campaign.body_html, delivery.recipient_name ?? '', unsubscribeUrl.toString());

        if (!delivery.recipient_email) {
          persistenceFailure = true;
          console.error(`[send-campaign] delivery ${safeId} — recipient_email is null, cannot send`);
          return;
        }

        console.log(`[send-campaign] delivery ${safeId} (${maskedEmail}) — sending via Resend, max attempts: ${Math.max(1, 4 - Number(attemptCount))}`);
        let sent: { messageId: string; attempts: number };
        try {
          sent = await sendResendEmail(resendKey, {
            to: delivery.recipient_email,
            subject: campaign.subject,
            html,
            idempotencyKey: delivery.idempotency_key,
          }, Math.max(1, 4 - Number(attemptCount)));
          console.log(`[send-campaign] delivery ${safeId} — Resend accepted: messageId=${sent.messageId} | attempts used: ${sent.attempts}`);
        } catch (error) {
          const resendError = error instanceof ResendError ? error : null;
          const usedAttempts = resendError?.attempts ?? 1;
          const finalAttemptCount = resendError && !resendError.retryable
            ? 3
            : Math.min(3, Number(attemptCount) + usedAttempts - 1);
          console.error(`[send-campaign] delivery ${safeId} (${maskedEmail}) — Resend FAILED | status: ${resendError?.status ?? 'network'} | retryable: ${resendError?.retryable ?? true} | message: ${error instanceof Error ? error.message : 'unknown'}`);
          const { error: updateError } = await db.from('email_deliveries').update({
            status: 'failed',
            attempt_count: finalAttemptCount,
            last_error: (error instanceof Error ? error.message : 'Email delivery failed').slice(0, 1000),
            lease_token: null,
            lease_expires_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', delivery.delivery_id).eq('lease_token', claimToken);
          if (updateError) {
            persistenceFailure = true;
            console.error(`[send-campaign] failed-update write error — delivery_id: ${safeId} | error: ${updateError.message}`);
          }
          return;
        }

        const { error: updateError, data: updated } = await db.from('email_deliveries').update({
          status: 'sent',
          attempt_count: Math.min(3, Number(attemptCount) + sent.attempts - 1),
          resend_message_id: sent.messageId,
          last_error: null,
          sent_at: new Date().toISOString(),
          lease_token: null,
          lease_expires_at: null,
          updated_at: new Date().toISOString(),
        }).eq('id', delivery.delivery_id).eq('lease_token', claimToken).select('id').maybeSingle();

        if (updateError || !updated) {
          persistenceFailure = true;
          console.error(`[send-campaign] sent-update write error — delivery_id: ${safeId} | error: ${updateError?.message ?? 'delivery lease was lost'}`);
        } else {
          totalProcessed++;
          console.log(`[send-campaign] delivery ${safeId} — persisted as sent`);
        }
      }));
      } catch (batchErr) {
        console.error('[send-campaign] unhandled error in delivery batch:', batchErr instanceof Error ? batchErr.message : batchErr);
        return json({ error: `Delivery batch failed unexpectedly: ${batchErr instanceof Error ? batchErr.message : 'unknown'}` }, 500);
      }

      if (persistenceFailure) {
        console.error('[send-campaign] persistence failure detected — aborting to avoid partial state');
        return json({ error: 'Could not persist recipient delivery state' }, 500);
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }

    console.log(`[send-campaign] all batches complete — total accepted and persisted: ${totalProcessed}`);
    console.log('[send-campaign] refreshing campaign stats…');

    const { data: stats, error: statsError } = await db.rpc('refresh_email_campaign_stats', {
      p_campaign_id: String(campaign.id),
      p_claim_token: claimToken,
    });
    console.log('[send-campaign] refresh_email_campaign_stats — error:', statsError?.message ?? null, '| result:', stats ?? null);

    if (statsError) {
      // The RPC raises an exception if the claim_token no longer matches (e.g. lease expired
      // between the last renewal and the stats call, or zero deliveries were claimed so the
      // campaign row was never updated with this token). Fall back to the same direct-count
      // approach used by Recover so we always return a clean response.
      console.warn('[send-campaign] stats RPC failed — falling back to direct count:', statsError.message);

      const { data: fallbackRows, error: fbErr } = await db
        .from('email_deliveries')
        .select('status')
        .eq('delivery_kind', 'campaign')
        .eq('campaign_id', String(campaign.id));

      if (fbErr) {
        console.error('[send-campaign] fallback stats query failed:', fbErr.message);
        return json({ error: 'Could not persist campaign statistics' }, 500);
      }

      const fbRows    = fallbackRows ?? [];
      const fbTotal   = fbRows.length;
      const fbSent    = fbRows.filter((r: any) => r.status === 'sent' || r.status === 'delivered').length;
      const fbFailed  = fbRows.filter((r: any) => r.status === 'failed' || r.status === 'bounced').length;
      const fbPending = fbRows.filter((r: any) => r.status === 'pending' || r.status === 'sending').length;
      const fbSkipped = fbRows.filter((r: any) => r.status === 'skipped').length;

      let fbStatus: string;
      if (fbPending > 0)                       fbStatus = 'sending';
      else if (fbTotal === 0 || fbSent === 0)   fbStatus = 'failed';
      else if (fbFailed > 0)                    fbStatus = 'partially_failed';
      else                                      fbStatus = 'sent';

      await db.from('email_campaigns').update({
        status:           fbStatus,
        total_eligible:   fbTotal,
        sent_count:       fbSent,
        failed_count:     fbFailed,
        pending_count:    fbPending,
        skipped_count:    fbSkipped,
        claim_token:      fbPending === 0 ? null : undefined,
        lease_expires_at: fbPending === 0 ? null : undefined,
        sent_at:          ['sent','partially_failed','failed'].includes(fbStatus)
                            ? (campaign.sent_at ?? new Date().toISOString())
                            : campaign.sent_at,
      }).eq('id', campaign.id);

      console.log('[send-campaign] fallback stats written — status:', fbStatus, '| sent:', fbSent, '| failed:', fbFailed, '| pending:', fbPending);
      return json({ success: true, campaign_status: fbStatus, sent_count: fbSent, failed_count: fbFailed, pending_count: fbPending, total_eligible: fbTotal, skipped_count: fbSkipped });
    }

    const summary = Array.isArray(stats) ? stats[0] : null;
    console.log('[send-campaign] final campaign status:', (summary as any)?.campaign_status, '| sent:', (summary as any)?.sent_count, '| failed:', (summary as any)?.failed_count, '| pending:', (summary as any)?.pending_count);
    return json({ success: true, ...summary });

  } catch (err) {
    console.error('[send-campaign] unhandled exception:', err instanceof Error ? err.message : err);
    return json({ error: 'Unexpected error' }, 500);
  }
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}
