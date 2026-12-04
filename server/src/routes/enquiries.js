import { Router } from 'express';
import { Enquiry } from '../models.js';
import { config } from '../config.js';
import { requireAdmin, csrfGuard } from '../middleware/auth.js';

const router = Router();

/**
 * Calls Google Apps Script webhook, verifies BOTH Google Sheet row append
 * and Email notification succeeded, and persists the verified delivery status
 * onto the Enquiry document in MongoDB.
 */
async function forwardEnquiryToGoogleWebhook(enquiry) {
  const webhookUrl = config.googleSheetsWebhookUrl;
  const now = new Date();

  const saveDelivery = async (delivery) => {
    try {
      await Enquiry.findByIdAndUpdate(enquiry._id, { delivery });
    } catch (dbErr) {
      console.error('[enquiries] Failed to save delivery status:', dbErr.message);
    }
    return delivery;
  };

  if (!webhookUrl) {
    return saveDelivery({
      status: 'not_configured',
      sheetUpdated: false,
      sheetRow: null,
      emailSent: false,
      verifiedAt: null,
      lastCheckedAt: now,
      error: 'GOOGLE_SHEETS_WEBHOOK_URL is not configured on the server.',
    });
  }

  try {
    const createdAt = enquiry.createdAt ? new Date(enquiry.createdAt) : now;
    const istTimestamp =
      createdAt.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
      }) + ' IST';

    const payload = {
      id: String(enquiry._id || ''),
      timestamp: istTimestamp,
      enquiryType: enquiry.enquiryType === 'domestic' ? 'Domestic (India)' : 'International',
      name: enquiry.name || '',
      company: enquiry.company || '',
      location:
        enquiry.enquiryType === 'domestic'
          ? enquiry.state || ''
          : enquiry.country || '',
      country: enquiry.country || '',
      state: enquiry.state || '',
      email: enquiry.email || '',
      phone: enquiry.phone || '',
      product: enquiry.product || '',
      volume: enquiry.volume || '',
      message: enquiry.message || '',
      notifyEmail: config.notifyEmail,
    };

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      // Google Apps Script returns HTML if deployment access isn't set to "Anyone" or script errored
    }

    if (!res.ok || !data || typeof data !== 'object') {
      const reason = !res.ok
        ? `Webhook responded with HTTP ${res.status}`
        : 'Webhook did not return JSON verification (check Apps Script deployment access is set to "Anyone").';
      console.warn(`[enquiries] ${reason}`);
      return saveDelivery({
        status: 'failed',
        sheetUpdated: false,
        sheetRow: null,
        emailSent: false,
        verifiedAt: null,
        lastCheckedAt: new Date(),
        error: reason,
      });
    }

    const sheetUpdated = data.sheetUpdated === true;
    const emailSent = data.emailSent === true;
    const sheetRow = Number.isInteger(data.sheetRow) ? data.sheetRow : null;

    const errors = [];
    if (!sheetUpdated) errors.push(data.sheetError || 'Google Sheet update was not verified');
    if (!emailSent) errors.push(data.emailError || 'Email notification was not verified');
    if (data.error && errors.length === 0) errors.push(String(data.error));

    let status = 'failed';
    if (sheetUpdated && emailSent) {
      status = 'verified';
    } else if (sheetUpdated || emailSent) {
      status = 'partial';
    }

    const delivery = {
      status,
      sheetUpdated,
      sheetRow,
      emailSent,
      verifiedAt: status === 'verified' ? new Date() : null,
      lastCheckedAt: new Date(),
      error: errors.join(' | ').slice(0, 500),
    };

    if (status === 'verified') {
      console.log(`[enquiries] Verified Google Sheet (row ${sheetRow ?? '?'}) & Email delivery.`);
    } else {
      console.warn(`[enquiries] Delivery ${status}: ${delivery.error}`);
    }

    return saveDelivery(delivery);
  } catch (err) {
    console.error('[enquiries] Failed to forward enquiry to Google Webhook:', err.message);
    return saveDelivery({
      status: 'failed',
      sheetUpdated: false,
      sheetRow: null,
      emailSent: false,
      verifiedAt: null,
      lastCheckedAt: new Date(),
      error: err.message || 'Network error calling Google Webhook',
    });
  }
}

// PUBLIC: Submit customer enquiry
router.post('/', async (req, res) => {
  try {
    const { name, email, phone, product, volume, message, company, country, state } = req.body || {};
    const enquiryType = req.body?.enquiryType === 'domestic' ? 'domestic' : 'international';
    const clip = (v, n = 200) => (v || '').toString().trim().slice(0, n);

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Please enter your name.' });
    }
    if (!email || typeof email !== 'string' || !/^\S+@\S+\.\S+$/.test(email.trim())) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Please enter a message or specifications.' });
    }
    if (enquiryType === 'international' && !clip(country)) {
      return res.status(400).json({ error: 'Please enter your country.' });
    }
    if (enquiryType === 'domestic' && !clip(state)) {
      return res.status(400).json({ error: 'Please enter your state.' });
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '';

    const enquiry = await Enquiry.create({
      enquiryType,
      name: clip(name),
      company: clip(company),
      country: enquiryType === 'international' ? clip(country) : '',
      state: enquiryType === 'domestic' ? clip(state) : '',
      email: email.trim().toLowerCase().slice(0, 254),
      phone: clip(phone, 40),
      product: clip(product),
      volume: clip(volume),
      message: message.trim().slice(0, 5000),
      status: 'new',
      clientIp: String(clientIp).split(',')[0].trim(),
    });

    // Fire-and-forget webhook to Google Sheets + Email notification
    forwardEnquiryToGoogleWebhook(enquiry);

    res.status(201).json({
      success: true,
      id: enquiry._id,
      message: 'Thank you! Your enquiry has been received. Our export team will reach out shortly.',
    });
  } catch (err) {
    console.error('[enquiries] Error creating enquiry:', err);
    res.status(500).json({ error: 'Failed to submit enquiry. Please try again or reach out directly via WhatsApp.' });
  }
});

// ADMIN: Check Google Sheets & Email webhook configuration and live connectivity
router.get('/webhook-status', requireAdmin, async (_req, res) => {
  const webhookUrl = config.googleSheetsWebhookUrl;
  const sheetUrl = config.googleSheetsUrl;
  const notifyEmail = config.notifyEmail;

  if (!webhookUrl) {
    return res.json({
      configured: false,
      reachable: false,
      notifyEmail,
      sheetUrl,
      error: 'GOOGLE_SHEETS_WEBHOOK_URL is not set in server environment variables.',
    });
  }

  try {
    const response = await fetch(webhookUrl, { method: 'GET', redirect: 'follow' });
    const raw = await response.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      // non-JSON response
    }

    if (response.ok && data && data.ok === true) {
      return res.json({
        configured: true,
        reachable: true,
        notifyEmail,
        sheetUrl,
        sheetName: data.sheetName || '',
        spreadsheetName: data.spreadsheetName || '',
        checkedAt: new Date().toISOString(),
      });
    }

    return res.json({
      configured: true,
      reachable: false,
      notifyEmail,
      sheetUrl,
      error: !response.ok
        ? `Webhook returned HTTP ${response.status}`
        : 'Webhook did not return valid health-check JSON. Re-deploy Apps Script with Access = "Anyone".',
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    return res.json({
      configured: true,
      reachable: false,
      notifyEmail,
      sheetUrl,
      error: err.message || 'Could not reach webhook URL.',
      checkedAt: new Date().toISOString(),
    });
  }
});

// ADMIN: Get all enquiries
router.get('/', requireAdmin, async (req, res) => {
  try {
    const { status } = req.query;
    const filter = status && status !== 'all' ? { status } : {};
    const enquiries = await Enquiry.find(filter).sort({ createdAt: -1 }).lean();
    res.json(enquiries);
  } catch (err) {
    console.error('[enquiries] Error fetching enquiries:', err);
    res.status(500).json({ error: 'Failed to fetch enquiries' });
  }
});

// ADMIN: Retry syncing an enquiry to Google Sheets & Email and verify both
router.post('/:id/retry-sync', requireAdmin, csrfGuard, async (req, res) => {
  try {
    const enquiry = await Enquiry.findById(req.params.id);
    if (!enquiry) return res.status(404).json({ error: 'Enquiry not found' });

    const delivery = await forwardEnquiryToGoogleWebhook(enquiry);
    const updated = await Enquiry.findById(req.params.id).lean();
    res.json({ enquiry: updated, delivery });
  } catch (err) {
    console.error('[enquiries] Error retrying sync:', err);
    res.status(500).json({ error: 'Failed to retry sync' });
  }
});

// ADMIN: Update enquiry status (new | contacted | archived)
router.patch('/:id', requireAdmin, csrfGuard, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['new', 'contacted', 'archived'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const enquiry = await Enquiry.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );
    if (!enquiry) return res.status(404).json({ error: 'Enquiry not found' });
    res.json(enquiry);
  } catch (err) {
    console.error('[enquiries] Error updating enquiry:', err);
    res.status(500).json({ error: 'Failed to update enquiry' });
  }
});

// ADMIN: Delete enquiry
router.delete('/:id', requireAdmin, csrfGuard, async (req, res) => {
  try {
    const deleted = await Enquiry.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Enquiry not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[enquiries] Error deleting enquiry:', err);
    res.status(500).json({ error: 'Failed to delete enquiry' });
  }
});

export default router;
