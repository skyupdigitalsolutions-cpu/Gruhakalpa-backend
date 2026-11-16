// ─────────────────────────────────────────────────────────────────────────
// Manual notifications — "send this to this lead"
//
// Lets an admin pick ONE lead (member / receipt) and re-send a particular
// notification over WhatsApp and/or email:
//   • receipt               — a specific receipt, PDF attached
//   • payment_confirmation  — "payment received" for a specific receipt
//   • member_added          — welcome / membership message
//   • site_booking          — site booking confirmation
//
// Routes (mounted in routes/paymentReminderRoutes.js, admin token required):
//   GET  /notifications/lead/:membership_id   → what can be sent to this lead
//   POST /notifications/send                  → send one notification
//
// Manual sends ignore the Automation Setup on/off toggles (the admin chose the
// channel explicitly) but still use the configured template names + number.
// Every attempt lands in MessageLog with kind "manual" and sentBy = admin id,
// so it shows up in "Messages Sent" and the client's Message History.
// ─────────────────────────────────────────────────────────────────────────

const Member = require("../models/Member");
const SiteBooking = require("../models/SiteBooking");
const Receipt = require("../models/Receipt");
const ReminderSettings = require("../models/ReminderSettings");
const cloudinary = require("../cloudinaryConfig");
const { phoneKey } = require("../utils/phone");
const { sendManualNotification } = require("../utils/eventNotifications");
const { sendPaymentConfirmation } = require("./paymentReminderController");

const TYPES = ["receipt", "payment_confirmation", "member_added", "site_booking"];
const CHANNELS = ["whatsapp", "email", "both"];

const safeName = (v) => String(v || "").replace(/[^a-zA-Z0-9]/g, "_");

const DEPOSIT_LABELS = {
  fixed_deposit: "Fixed Deposit",
  recurring_deposit: "Recurring Deposit",
};

// Download a public PDF (Cloudinary) and return it as base64, or null.
const fetchPdfBase64 = async (url) => {
  if (!url) return null;
  try {
    const r = await fetch(url);
    if (!r.ok) {
      console.warn(`⚠️ PDF fetch ${r.status} for ${url}`);
      return null;
    }
    return Buffer.from(await r.arrayBuffer()).toString("base64");
  } catch (e) {
    console.warn("⚠️ PDF fetch failed:", e.message);
    return null;
  }
};

// Upload a base64 PDF to Cloudinary under a public, UNIQUE id and return the
// secure_url. Used for manual receipt sends so the WhatsApp document is always
// this exact receipt — the original upload uses "<project>_<membershipId>",
// which every receipt of the same member overwrites.
const uploadPdf = (pdfBase64, folder, publicId) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "raw",
        format: "pdf",
        public_id: publicId,
        overwrite: true,
        type: "upload",
        access_mode: "public",
      },
      (error, result) => (error ? reject(error) : resolve(result.secure_url)),
    );
    stream.end(Buffer.from(pdfBase64, "base64"));
  });

// Find the membership-receipt PDF uploaded when the member was created
// (memberController.sendMemberReceipt → "member-receipts/MemberReceipt_<id>").
const findMemberReceiptPdfUrl = async (membership_id) => {
  const base = `member-receipts/MemberReceipt_${safeName(membership_id)}`;
  for (const id of [base, `${base}.pdf`]) {
    try {
      const res = await cloudinary.api.resource(id, { resource_type: "raw" });
      if (res?.secure_url) return res.secure_url;
    } catch (_) {
      // not found under this id — try the next
    }
  }
  return null;
};

// Find all receipts for a lead (membership id or legacy seniority no).
const receiptsFor = (membership_id) =>
  Receipt.find({
    $or: [{ membershipid: membership_id }, { seniority_no: membership_id }],
  })
    .sort({ date: -1, createdAt: -1 })
    .lean();

// GET /notifications/lead/:membership_id
// Everything the "Send notification" modal needs for one lead.
exports.getLeadOptions = async (req, res) => {
  try {
    const mid = String(req.params.membership_id || "").trim();
    if (!mid) {
      return res
        .status(400)
        .json({ success: false, message: "membership_id is required" });
    }

    const [member, booking, receipts, settings] = await Promise.all([
      Member.findOne({ membership_id: mid }).lean(),
      SiteBooking.findOne({ membership_id: mid }).lean(),
      receiptsFor(mid),
      ReminderSettings.getSettings(),
    ]);

    const latest = receipts[0] || null;
    const wa = settings.whatsapp || {};

    res.json({
      success: true,
      data: {
        membership_id: mid,
        contact: {
          name: member?.name || booking?.name || latest?.name || "",
          mobile:
            member?.mobile || booking?.mobilenumber || latest?.mobilenumber || "",
          email: member?.email || latest?.email || "",
        },
        member: member
          ? {
              name: member.name,
              mobile: member.mobile,
              email: member.email,
              membershiptype: member.membershiptype,
            }
          : null,
        booking: booking
          ? {
              name: booking.name,
              projectname: booking.projectname,
              sitedimension: booking.sitedimension,
              totalamount: booking.totalamount,
              mobilenumber: booking.mobilenumber,
            }
          : null,
        receipts,
        // Which WhatsApp templates are configured, so the UI can warn early.
        templates: {
          receipt: !!wa.templateReceipt,
          payment_confirmation: !!wa.templateConfirmation,
          member_added: !!wa.templateMemberAdded,
          site_booking: !!wa.templateSiteBooking,
        },
      },
    });
  } catch (err) {
    console.error("❌ getLeadOptions error:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to load lead details" });
  }
};

// POST /notifications/send
// body: {
//   type: receipt | payment_confirmation | member_added | site_booking,
//   membership_id,            // required unless type=receipt with receiptId
//   receiptId,                // required for receipt; optional for confirmation
//   channel: whatsapp | email | both   (default both)
//   mobile, email,            // optional recipient overrides
//   pdfBase64, pdfFilename    // receipt only: freshly generated PDF (optional)
// }
exports.sendNotification = async (req, res) => {
  try {
    const {
      type,
      receiptId,
      channel = "both",
      mobile,
      email,
      pdfBase64,
      pdfFilename,
    } = req.body || {};
    let membership_id = String(req.body?.membership_id || "").trim();

    if (!TYPES.includes(type)) {
      return res.status(400).json({
        success: false,
        message: `type must be one of: ${TYPES.join(", ")}`,
      });
    }
    if (!CHANNELS.includes(channel)) {
      return res.status(400).json({
        success: false,
        message: "channel must be whatsapp, email or both",
      });
    }

    const channels = channel === "both" ? ["whatsapp", "email"] : [channel];
    const sentBy = req.admin?.admin_id || req.admin?.name || "admin";
    const overrides = {
      mobile: mobile ? phoneKey(mobile) : "",
      email: typeof email === "string" ? email.trim() : "",
    };

    // Load the receipt if one was referenced (receipt / payment confirmation).
    let receipt = null;
    if (receiptId) {
      receipt = await Receipt.findById(receiptId).lean();
      if (!receipt) {
        return res
          .status(404)
          .json({ success: false, message: "Receipt not found" });
      }
      const receiptMid = receipt.membershipid || receipt.seniority_no || "";
      if (!membership_id) membership_id = receiptMid;
      if (membership_id && receiptMid && membership_id !== receiptMid) {
        return res.status(400).json({
          success: false,
          message: "That receipt belongs to a different member.",
        });
      }
    }

    if (!membership_id) {
      return res
        .status(400)
        .json({ success: false, message: "membership_id is required" });
    }

    let logs = [];

    // ── Receipt (PDF attached) ──
    if (type === "receipt") {
      if (!receipt) {
        return res
          .status(400)
          .json({ success: false, message: "Select a receipt to send." });
      }
      if (receipt.cancelled) {
        return res.status(400).json({
          success: false,
          message: `Receipt ${receipt.receipt_no} is cancelled — not sent.`,
        });
      }

      const filename =
        pdfFilename ||
        `${safeName(receipt.projectname)}_${safeName(membership_id)}_${safeName(
          receipt.receipt_no,
        )}.pdf`;

      let pdfUrl = null;
      let emailPdf = pdfBase64 || null;

      if (pdfBase64) {
        try {
          pdfUrl = await uploadPdf(
            pdfBase64,
            "receipts/sent",
            `Receipt_${safeName(receipt.receipt_no)}`,
          );
        } catch (e) {
          console.error("⚠️ Manual receipt PDF upload failed:", e.message);
          pdfUrl = receipt.pdfUrl || null;
        }
      } else {
        pdfUrl = receipt.pdfUrl || null;
        emailPdf = await fetchPdfBase64(pdfUrl);
      }

      const paymentType =
        DEPOSIT_LABELS[receipt.paymentcategory] ||
        (receipt.paymentcategory && receipt.paymentcategory !== "site"
          ? "Deposit"
          : "Site Payment");

      logs = await sendManualNotification({
        type: "receipt",
        channels,
        sentBy,
        overrides,
        payload: {
          membership_id,
          name: receipt.name,
          mobile: receipt.mobilenumber ? String(receipt.mobilenumber) : "",
          email: receipt.email || "",
          receiptNo: receipt.receipt_no,
          amount: receipt.amountpaid,
          paymentType,
          pdfUrl,
          pdfBase64: emailPdf,
          pdfFilename: filename,
        },
      });
    }

    // ── Payment confirmation ──
    if (type === "payment_confirmation") {
      let src = receipt;
      if (!src) {
        const all = await receiptsFor(membership_id);
        src =
          all.find(
            (r) => !r.cancelled && (r.paymentcategory || "site") === "site",
          ) || null;
      }
      if (!src) {
        return res.status(400).json({
          success: false,
          message: "No site receipt found to confirm for this member.",
        });
      }
      if ((src.paymentcategory || "site") !== "site") {
        return res.status(400).json({
          success: false,
          message: "Payment confirmation applies to site payments only.",
        });
      }
      logs = await sendPaymentConfirmation({
        membership_id,
        amountPaid: src.amountpaid,
        date: src.date,
        channels,
        sentBy,
        overrides,
      });
    }

    // ── Welcome / member added ──
    if (type === "member_added") {
      const member = await Member.findOne({ membership_id }).lean();
      if (!member) {
        return res
          .status(404)
          .json({ success: false, message: "Member not found" });
      }
      const pdfUrl = await findMemberReceiptPdfUrl(membership_id);
      logs = await sendManualNotification({
        type: "member_added",
        channels,
        sentBy,
        overrides,
        payload: {
          ...member,
          _receiptPdfUrl: pdfUrl,
          _receiptPdfBase64: await fetchPdfBase64(pdfUrl),
        },
      });
    }

    // ── Site booking ──
    if (type === "site_booking") {
      const booking = await SiteBooking.findOne({ membership_id }).lean();
      if (!booking) {
        return res
          .status(404)
          .json({ success: false, message: "No site booking for this member" });
      }
      logs = await sendManualNotification({
        type: "site_booking",
        channels,
        sentBy,
        overrides,
        payload: booking,
      });
    }

    const failed = logs.filter((l) => l.status !== "sent");
    const sent = logs.length - failed.length;

    res.json({
      success: logs.length > 0 && failed.length === 0,
      message:
        failed.length === 0
          ? `Sent via ${logs.map((l) => (l.channel === "whatsapp" ? "WhatsApp" : "Email")).join(" + ")}.`
          : sent > 0
            ? "Partly sent — see the failed channel below."
            : "Not sent — see the reason below.",
      data: logs.map((l) => ({
        channel: l.channel,
        to: l.to,
        status: l.status,
        error: l.error || l._logError || "",
      })),
    });
  } catch (err) {
    console.error("❌ sendNotification error:", err);
    res.status(500).json({
      success: false,
      message: err.message || "Failed to send notification",
    });
  }
};