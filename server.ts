import express from "express";
import cors from "cors";
import { createServer as createViteServer } from "vite";
import fs from "fs";
import path from "path";
import TelegramBot from "node-telegram-bot-api";
import cron from "node-cron";
import { initializeApp } from "firebase/app";
import { 
  getFirestore, 
  collection, 
  doc, 
  setDoc, 
  addDoc, 
  updateDoc, 
  deleteDoc,
  serverTimestamp, 
  increment, 
  getDoc, 
  getDocs, 
  query, 
  limit, 
  where 
} from "firebase/firestore";
import axios from "axios";
import admin from "firebase-admin";
import { getAuth as getAdminAuth } from "firebase-admin/auth";

// Constants
const PORT = 3000;
const STATS_TOKEN = process.env.T_CRM_STATS;
const REG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "8737636600:AAG5_689dTtF_E8-3BM-YLV2j43O2Ztxi4U";
const igToken = process.env.INSTAGRAM_PAGE_ACCESS_TOKEN;
const igVerifyToken = process.env.INSTAGRAM_VERIFY_TOKEN;

async function startServer() {
  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Helper to send daily stats report
  const sendDailyReport = async (targetChatId?: string) => {
    const activeBot = getStatsBot(true);
    if (!activeBot) return;

    const reportChatId = targetChatId || process.env.BOSS_CHAT_ID;
    if (!reportChatId) {
      console.warn("Daily Report: BOSS_CHAT_ID is not set.");
      return;
    }

    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const allLeadsSnap = await getDocs(collection(db, "leads"));
      const rawLeads = allLeadsSnap.docs.map(d => {
        const data = d.data() as any;
        const createdAt = data.createdAt?.toDate ? data.createdAt.toDate() : (data.createdAt ? new Date(data.createdAt) : new Date(0));
        return { ...data, createdAtDate: createdAt };
      });

      const businesses = [
        { id: 'shahrisabz', name: 'SHXTT' },
        { id: 'smart_consulting', name: 'Smart Consulting' }
      ];

      const dateStr = new Date().toLocaleDateString('uz-UZ', { day: 'numeric', month: 'long' });
      let message = `📊 *T-CRM HISOBOTI* (${dateStr})\n\n`;

      for (const biz of businesses) {
        const bizLeads = rawLeads.filter(l => (l.businessId || 'shahrisabz') === biz.id);
        
        const totalLeadsCount = bizLeads.length;
        const todayLeads = bizLeads.filter(l => l.createdAtDate >= today);
        
        const todayCount = todayLeads.length;
        const wonCount = todayLeads.filter(l => l.status === 'won').length;
        const lostCount = todayLeads.filter(l => l.status === 'lost').length;
        const negotiatingCount = todayLeads.filter(l => l.status === 'negotiating').length;
        const interviewCount = todayLeads.filter(l => l.status === 'interview').length;

        const opStats: Record<string, { total: number, won: number }> = {};
        todayLeads.forEach(l => {
          if (l.operatorName && l.operatorName !== "Tayinlanmagan") {
            if (!opStats[l.operatorName]) opStats[l.operatorName] = { total: 0, won: 0 };
            opStats[l.operatorName].total++;
            if (l.status === 'won') opStats[l.operatorName].won++;
          }
        });

        const operatorReport = Object.entries(opStats)
          .sort(([, a], [, b]) => b.total - a.total)
          .map(([name, stats]) => `👤 ${name}: ${stats.total} (✅ ${stats.won})`)
          .join("\n");

        message += `🏢 *${biz.name} FILIALI*\n` +
          `📉 Jami leadlar: *${totalLeadsCount}*\n` +
          `📈 Bugun kelgan: *${todayCount}*\n` +
          `✅ Qabul qilingan: *${wonCount}*\n` +
          `❌ Rad etilgan: *${lostCount}*\n` +
          `🤝 Muzokara: *${negotiatingCount}*\n` +
          `📅 Suhbatga yozilgan: *${interviewCount}*\n\n` +
          (operatorReport ? `🏆 *Operatorlar (Bugun):*\n${operatorReport}\n\n` : `❕ Bugun hali operatorlarga leadlar biriktirilmagan.\n\n`);
      }

      await activeBot.sendMessage(reportChatId, message, { parse_mode: "Markdown" });
      console.log(`[STATS] Combined report sent to ${reportChatId}`);
    } catch (err: any) {
      console.error("[STATS] Failed to send report:", err.message);
    }
  };

  // Schedule daily report at 18:00 (UTC+5 -> 13:00 UTC)
  cron.schedule("0 13 * * *", () => {
    if (process.env.BOSS_CHAT_ID) {
      console.log("[CRON] Triggering scheduled stats report...");
      sendDailyReport();
    }
  });

  // Health check for Cloud Run
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Load Firebase Config safely inside startServer
  let firebaseConfig: any;
  try {
    if (process.env.FIREBASE_CONFIG) {
      firebaseConfig = JSON.parse(process.env.FIREBASE_CONFIG);
    } else {
      const configPath = path.resolve(process.cwd(), "firebase-applet-config.json");
      console.log(`Loading config from: ${configPath}`);
      firebaseConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch (err: any) {
    console.error("FAILED TO LOAD FIREBASE CONFIG:", err.message);
    throw new Error(`Firebase configuration error: ${err.message}`);
  }

  // Firebase Client SDK initialization
  const firebaseApp = initializeApp(firebaseConfig);
  const db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);

  // Admin SDK initialization (keep for Auth if needed)
  if (!admin.apps.length) {
    console.log(`[INIT] Initializing Admin SDK for Auth...`);
    admin.initializeApp({
      projectId: firebaseConfig.projectId
    });
  }
  const adminApp = admin.apps[0];
  const adminAuth = getAdminAuth(adminApp);

  // Auth middleware
  const authenticate = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      console.warn(`[AUTH] Missing or invalid auth header for ${req.method} ${req.path}`);
      return res.status(401).json({ error: 'Avtorizatsiyadan o\'tilmagan' });
    }
    const token = authHeader.split('Bearer ')[1];
    if (!token || token === "undefined") {
      console.warn(`[AUTH] Undefined token for ${req.method} ${req.path}`);
      return res.status(401).json({ error: 'Token topilmadi' });
    }

    try {
      const decodedToken = await adminAuth.verifyIdToken(token);
      (req as any).user = decodedToken;
      next();
    } catch (error: any) {
      console.error(`[AUTH] Token verification failed for ${req.method} ${req.path}:`, error.message);
      res.status(401).json({ error: 'Token yaroqsiz', details: error.message });
    }
  };

  console.log(`[INIT] Firebase initialized. Project: ${firebaseConfig.projectId}, Database: ${firebaseConfig.firestoreDatabaseId}`);

  // Test connection
  (async () => {
    try {
      const snap = await getDocs(query(collection(db, "leads"), limit(1)));
      console.log(`[DEBUG] Client SDK connection test successful. Found ${snap.size} leads.`);
    } catch (err: any) {
      console.error("[DEBUG] Client SDK connection test FAILED:", err.message);
    }
  })();

  // Endpoint to create a user (Admin only in real app)
  app.post("/api/users", async (req, res) => {
    const { email, password, fullName, phone, age, address, role, businessId } = req.body;
    try {
      const userRecord = await adminAuth.createUser({
        email,
        password,
        displayName: fullName,
      });

      // Save to users collection using Client SDK
      await setDoc(doc(db, "users", userRecord.uid), {
        fullName,
        phone,
        age,
        address,
        role,
        businessId: businessId || "shahrisabz",
        isComplete: true
      });

      // Also add as operator
      if (role === 'operator' || role === 'manager') {
        await setDoc(doc(db, "operators", userRecord.uid), {
          name: fullName,
          phone,
          age,
          address,
          role,
          businessId: businessId || "shahrisabz",
          activeLeads: 0,
          wonLeads: 0
        });
      }

      res.status(201).json({ success: true, uid: userRecord.uid });
    } catch (err: any) {
      console.error("User Creation Error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  let statsBot: TelegramBot | null = null;
  let regBot: TelegramBot | null = null;

  const getStatsBot = (startPolling = true) => {
    if (!STATS_TOKEN) return getRegBot(startPolling); // Fallback to reg bot if stats token not set
    if (!statsBot) {
      statsBot = new TelegramBot(STATS_TOKEN, { polling: startPolling });
      statsBot.on("polling_error", (err: any) => {
        if (err.message && err.message.includes("409 Conflict")) {
          console.warn("Stats Bot: 409 Conflict (multiple instances).");
        } else {
          console.error("Stats Bot Polling Error:", err.message || err);
        }
      });
    }
    return statsBot;
  };

  const getRegBot = (startPolling = true) => {
    if (!REG_TOKEN) return null;
    if (!regBot) {
      regBot = new TelegramBot(REG_TOKEN, { polling: startPolling });
      regBot.on("polling_error", (err: any) => {
        if (err.message && err.message.includes("409 Conflict")) {
          console.warn("Reg Bot: 409 Conflict (multiple instances).");
        } else {
          console.error("Reg Bot Polling Error:", err.message || err);
        }
      });
    }
    return regBot;
  };

  // Bot Status check
  app.get("/api/bot-status", async (req, res) => {
    const activeBot = getRegBot(true) || getStatsBot(true);
    if (!activeBot) return res.status(404).json({ error: "Telegram tokeni topilmadi" });
    try {
      const me = await activeBot.getMe();
      
      // Get some basic stats from DB
      const chatsSnapshot = await getDocs(collection(db, "chats"));
      const botLeadsSnapshot = await getDocs(query(collection(db, "leads"), where("platform", "==", "telegram")));
      
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      
      const todayLeadsCount = botLeadsSnapshot.docs.filter(d => {
        const data = d.data();
        const createdAt = data.createdAt?.toDate ? data.createdAt.toDate() : new Date(data.createdAt);
        return createdAt >= today;
      }).length;

      res.json({
        username: me.username,
        firstName: me.first_name,
        webhook: "Polling rejimi faol",
        instagram: !!igToken ? "Sozlangan" : "Sozlanmagan",
        totalChats: chatsSnapshot.size,
        totalBotLeads: botLeadsSnapshot.size,
        todayBotLeads: todayLeadsCount
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- FACEBOOK/INSTAGRAM WEBHOOK DATA (POST) ---
  app.post(["/api/instagram-webhook", "/api/webhook/facebook/smart_consulting"], async (req, res) => {
    const body = req.body;

    // Instagram Messages - DISABLED by user request
    if (body.object === "instagram") {
      return res.status(200).send("DISABLED");
    }

    // 2. Facebook Page Lead Gen Forms
    if (body.object === "page") {
      for (const entry of body.entry) {
        if (entry.changes) {
          for (const change of entry.changes) {
            if (change.field === "leadgen") {
              const leadId = change.value.leadgen_id;
              console.log(`New Lead Received: ${leadId}`);
              
              try {
                await addDoc(collection(db, "leads"), {
                  fullName: "Yangi Lead (Formadan)",
                  phone: "Noma'lum",
                  address: "Forma orqali",
                  age: "Noma'lum",
                  status: "new", // Always new by default
                  platform: "facebook_form",
                  source: `Lead ID: ${leadId}`,
                  operatorId: null,
                  operatorName: "Tayinlanmagan",
                  businessId: req.query.businessId || (req.path.includes('smart_consulting') ? 'smart_consulting' : "shahrisabz"),
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                });
              } catch (err) {
                console.error("LeadGen Save Error:", err);
              }
            }
          }
        }
      }
      return res.status(200).send("EVENT_RECEIVED");
    }

    res.status(404).json({ error: "Not Found: Instagram object not matched" });
  });

  // Webhook Verification (GET)
app.get(["/api/webhook/facebook", "/api/instagram-webhook", "/api/webhook/facebook/smart_consulting", "/api/webhook/smart_consulting"], (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  // Use the environment variable or a default safe one for the user
  const VERIFY_TOKEN = process.env.FACEBOOK_VERIFY_TOKEN || "my_secure_verify_token_123";

  if (mode && token) {
    if (mode === "subscribe" && token === VERIFY_TOKEN) {
      console.log("WEBHOOK_VERIFIED");
      return res.status(200).send(challenge);
    } else {
      console.warn("WEBHOOK_VERIFICATION_FAILED: Token mismatch");
      return res.status(403).json({ error: "Forbidden: Webhook verify token mismatch" });
    }
  }
  res.status(404).json({ error: "Not Found: No mode or token" });
});

// Webhook logs for debugging
let webhookLogs: any[] = [];

// CRM: Create Manual/Webhook Lead
app.post(["/api/leads", "/api/webhook/facebook", "/api/webhook/smart_consulting"], async (req, res, next) => {
    // If it's the CRM calling /api/leads, we should authenticate
    if (req.path === "/api/leads") {
      return authenticate(req, res, () => handlePostLeads(req, res));
    }
    return handlePostLeads(req, res);
});

async function handlePostLeads(req: express.Request, res: express.Response) {
    try {
      const logEntry = {
        timestamp: new Date().toISOString(),
        body: req.body || {},
        headers: req.headers,
        method: req.method,
        path: req.path
      };
      webhookLogs.unshift(logEntry);
      if (webhookLogs.length > 20) webhookLogs.pop();

      console.log(`--- [WEBHOOK] Received call to ${req.path} ---`);
      
      const body = req.body || {};

      // Robust mapping for different platforms (Ads, Zapier, Make)
      const normalizePhone = (phone: any) => {
        if (!phone) return "Noma'lum";
        let cleaned = String(phone).replace(/\D/g, ''); // keep only digits
        
        // If it starts with 998 and has 12 digits (998 + 9 digits), strip 998
        if (cleaned.startsWith('998') && cleaned.length === 12) {
          cleaned = cleaned.substring(3);
        }
        // If it starts with 8 and is 10 digits (Russian format sometimes?), strip 8
        else if (cleaned.startsWith('8') && cleaned.length === 10) {
          cleaned = cleaned.substring(1);
        }
        // Return cleaned 9-digit number
        return cleaned;
      };

      const findField = (queries: string[]) => {
        if (!body || typeof body !== 'object') return null;
        
        // Search in body keys
        const keys = Object.keys(body);
        for (const key of keys) {
          const lowerKey = key.toLowerCase();
          if (queries.some(q => lowerKey === q.toLowerCase() || lowerKey.includes(q.toLowerCase()))) {
            return body[key];
          }
        }
        
        // Deep search for FacebookAds/Make nested fields
        if (body.field_data && Array.isArray(body.field_data)) {
          for (const field of body.field_data) {
            const fieldName = (field.name || "").toLowerCase();
            if (queries.some(q => fieldName === q.toLowerCase() || fieldName.includes(q.toLowerCase()))) {
              return field.values?.[0] || field.value;
            }
          }
        }
        return null;
      };

      const name = body.fullName || body.name || findField(['full name', 'first_name', 'ism', 'f.i.sh', 'client name', 'fullname']) || "Yangi Lead";
      const rawPhone = body.phone || body.phone_number || findField(['phone', 'tel', 'telefon', 'nomer', 'number', 'mobile', 'telephone']) || "Noma'lum";
      const userPhone = rawPhone !== "Noma'lum" ? normalizePhone(rawPhone) : "Noma'lum";
      const userAddress = body.address || body.city || findField(['address', 'location', 'manzil', 'shahar', 'city', 'tuman', 'viloyat']) || "Noma'lum";
      const userDirection = body.direction || body.course || findField(['direction', 'course', 'yo\'nalish', 'yonalish', 'yunalish', 'interested', 'yonalish']) || "Yo'nalishsiz";
      const userCertified = body.certified || findField(['certified', 'sertifikat', 'certificate']) || "";
      const userAge = body.age || "Noma'lum";
      
      // Determine businessId
      let businessId = body.businessId || req.query.businessId;
      if (!businessId) {
        if (req.path.includes('smart_consulting')) {
          businessId = "smart_consulting";
        } else {
          businessId = "shahrisabz";
        }
      }

      const leadData = {
        fullName: String(name),
        phone: String(userPhone),
        address: String(userAddress),
        age: userAge,
        direction: String(userDirection),
        certified: String(userCertified),
        status: "new",
        platform: body.platform || "webhook",
        source: body.source || (body.ad_name ? body.ad_name : "Tashqi manba"),
        operatorId: body.operatorId || null,
        operatorName: body.operatorName || "Tayinlanmagan",
        businessId: String(businessId),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const docRef = await addDoc(collection(db, "leads"), leadData);
      console.log(`✅ [WEBHOOK] Created lead ${docRef.id} for business ${businessId}`);
      
      return res.status(201).json({ id: docRef.id, success: true });
    } catch (err: any) {
      console.error("❌ [WEBHOOK] Error processing request:", err);
      return res.status(500).json({ 
        error: "Serverda xatolik yuz berdi", 
        message: err.message,
        timestamp: new Date().toISOString()
      });
    }
}

app.get("/api/webhook-logs", (req, res) => {
  res.json(webhookLogs);
});

  // CRM: Delete Lead
  app.delete("/api/leads/:id", authenticate, async (req, res) => {
    const { id } = req.params;
    const requesterUid = (req as any).user.uid;
    console.log(`[DELETE /api/leads/${id}] Request by ${requesterUid}`);

    try {
      // Check if requester is admin - Check users collection first
      const requesterUserRef = doc(db, "users", requesterUid);
      const requesterUserSnap = await getDoc(requesterUserRef);
      let requesterRole = 'user';
      
      if (requesterUserSnap.exists()) {
        requesterRole = requesterUserSnap.data().role;
      } else {
        // Fallback to operators collection just in case
        const requesterOpRef = doc(db, "operators", requesterUid);
        const requesterOpSnap = await getDoc(requesterOpRef);
        if (requesterOpSnap.exists()) {
          requesterRole = requesterOpSnap.data().role;
        }
      }
      
      console.log(`[AUTH] Requester ${requesterUid} role: ${requesterRole}`);

      if (requesterRole !== 'admin') {
        return res.status(403).json({ error: "Leadlarni faqat adminlar o'chira oladi" });
      }

      const leadRef = doc(db, "leads", id);
      const leadSnap = await getDoc(leadRef);
      if (!leadSnap.exists()) {
        console.warn(`[DELETE /api/leads/${id}] Lead not found`);
        return res.status(404).json({ error: "Lead topilmadi" });
      }
      
      const leadData = leadSnap.data() || {};
      
      // Update operator stats
      if (leadData.operatorId) {
         console.log(`[DELETE /api/leads/${id}] decrementing activeLeads for ${leadData.operatorId}`);
         const opRef = doc(db, "operators", leadData.operatorId);
         const opSnap = await getDoc(opRef);
         if (opSnap.exists()) {
           await updateDoc(opRef, { activeLeads: increment(-1) });
         }
      }

      const logPath = path.resolve(process.cwd(), "deletion_logs.txt");
      await fs.promises.appendFile(logPath, `Deleted lead: ${id} at ${new Date().toISOString()}\n`);
      
      await deleteDoc(leadRef);
      console.log(`[DELETE /api/leads/${id}] Success`);
      res.json({ success: true });
    } catch (err: any) {
      console.error(`[DELETE /api/leads/${id}] ERROR:`, err);
      res.status(500).json({ error: err.message, stack: err.stack, code: err.code });
    }
  });

  // CRM: List Operators
  app.get("/api/operators", async (req, res) => {
    try {
      const snapshot = await getDocs(collection(db, "operators"));
      const list = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      res.json(list);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });  

  // CRM: Update Lead Status & Assignment
  app.patch("/api/leads/:id", authenticate, async (req, res) => {
    const { id } = req.params;
    const { status, operatorId, operatorName, fullName, phone, address, age, direction, comment, source } = req.body;
    const requesterUid = (req as any).user.uid;
    
    console.log(`[PATCH /api/leads/${id}] Attempting update by ${requesterUid}`);
    try {
      const leadRef = doc(db, "leads", id);
      const leadSnap = await getDoc(leadRef);
      if (!leadSnap.exists()) {
        console.warn(`[PATCH /api/leads/${id}] Lead not found`);
        return res.status(404).json({ error: "Lead topilmadi" });
      }
      
      const oldData = leadSnap.data() || {};
      
      // Ownership check: If assigned, only owner or admin can edit
      // Check users collection for role
      const requesterUserRef = doc(db, "users", requesterUid);
      const requesterUserSnap = await getDoc(requesterUserRef);
      let requesterRole = 'user';
      
      if (requesterUserSnap.exists()) {
        requesterRole = requesterUserSnap.data().role;
      } else {
        const requesterOpRef = doc(db, "operators", requesterUid);
        const requesterOpSnap = await getDoc(requesterOpRef);
        if (requesterOpSnap.exists()) {
          requesterRole = requesterOpSnap.data().role;
        }
      }
      
      console.log(`[PATCH /api/leads/${id}] Requester ${requesterUid} role: ${requesterRole}`);

      const isOwner = oldData.operatorId === requesterUid;
      const isAdmin = requesterRole === 'admin';

      if (oldData.operatorId && !isOwner && !isAdmin) {
        console.warn(`[PATCH /api/leads/${id}] Denied: Requester ${requesterUid} is not owner ${oldData.operatorId} and not admin`);
        return res.status(403).json({ error: "Ushbu leadni tahrirlash huquqi sizda yo'q" });
      }

      // If not admin, prevent assigning to others or changing info if already assigned
      if (!isAdmin && operatorId && operatorId !== requesterUid) {
        return res.status(403).json({ error: "Siz faqat o'zingizga lead biriktira olasiz" });
      }

      const updateData: any = {
        updatedAt: serverTimestamp()
      };
      
      if (status) updateData.status = status;
      if (operatorId) updateData.operatorId = operatorId;
      if (operatorName) updateData.operatorName = operatorName;
      if (fullName) updateData.fullName = fullName;
      if (phone) {
        // Normalize phone on update too
        let cleaned = String(phone).replace(/\D/g, '');
        if (cleaned.startsWith('998') && cleaned.length > 9) {
          cleaned = cleaned.substring(3);
        }
        updateData.phone = cleaned;
      }
      if (address) updateData.address = address;
      if (age) updateData.age = age;
      if (direction) updateData.direction = direction;
      if (comment !== undefined) updateData.comment = comment;
      if (source) updateData.source = source;

      console.log(`[PATCH /api/leads/${id}] Updating Firestore...`);
      await updateDoc(leadRef, updateData);
      console.log(`[PATCH /api/leads/${id}] Firestore update successful`);

      // Update Operator Stats
      if (operatorId && oldData.operatorId !== operatorId) {
         console.log(`[PATCH /api/leads/${id}] Assignment changed from ${oldData.operatorId} to ${operatorId}`);
         const opRef = doc(db, "operators", operatorId);
         const opSnap = await getDoc(opRef);
         if (opSnap.exists()) {
           await updateDoc(opRef, { activeLeads: increment(1) });
         }
         
         if (oldData.operatorId) {
           const oldOpRef = doc(db, "operators", oldData.operatorId);
           const oldOpSnap = await getDoc(oldOpRef);
           if (oldOpSnap.exists()) {
             await updateDoc(oldOpRef, { activeLeads: increment(-1) });
           }
         }
      }

      if (status === "won" && oldData.status !== "won") {
        const opId = operatorId || oldData.operatorId;
        if (opId) {
          const opRef = doc(db, "operators", opId);
          const opSnap = await getDoc(opRef);
          if (opSnap.exists()) {
            await updateDoc(opRef, { wonLeads: increment(1) });
          }
        }
      }

      res.json({ success: true });
    } catch (err: any) {
      console.error(`[PATCH /api/leads/${id}] Error:`, err);
      res.status(500).json({ error: err.message, stack: err.stack, code: err.code });
    }
  });

  // CRM: Mark Chat as Read
  app.post("/api/chats/:id/read", async (req, res) => {
    const { id } = req.params;
    try {
      const chatRef = doc(db, "chats", id);
      await updateDoc(chatRef, { unreadCount: 0 });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/send-message", async (req, res) => {
    const { chatId, text, platform } = req.body;
    if (!chatId || !text) return res.status(400).json({ error: "ChatId yoki matn yetishmayapti" });

    try {
      if (platform === "telegram") {
        const activeBot = getRegBot(true);
        if (!activeBot) throw new Error("Telegram tokeni sozlanmagan");
        await activeBot.sendMessage(chatId, text);
      } else {
        throw new Error("Instagram DM vaqtincha to'xtatilgan");
      }

      const messagesRef = collection(db, "chats", chatId, "messages");
      await addDoc(messagesRef, {
        text,
        sender: "admin",
        platform: platform || "telegram",
        chatId,
        timestamp: serverTimestamp(),
      });
      
      const chatRef = doc(db, "chats", chatId);
      await updateDoc(chatRef, {
        lastMessage: text,
        updatedAt: serverTimestamp(),
        unreadCount: 0, // Reset when admin replies
      });
      
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Telegram Bot Logic
  const setupBot = async () => {
    const sBot = getStatsBot(true);
    const rBot = getRegBot(true);

    if (!sBot && !rBot) return;

    const normalizeBotPhone = (phone: string) => {
      let cleaned = phone.replace(/\D/g, '');
      if (cleaned.startsWith('998') && cleaned.length > 9) {
        cleaned = cleaned.substring(3);
      }
      return cleaned;
    };

    const adminUsernames = ["AZIMOV_SIROJIDDIN", "timur_cg"];

    // Handler for Stats Bot
    if (sBot && STATS_TOKEN) {
      console.log("[INIT] Setting up Stats Bot handlers...");
      sBot.on("message", async (msg) => {
        try {
          if (!msg.text) return;
          const text = msg.text;
          const chatId = msg.chat.id.toString();
          const currentUsername = msg.from?.username || "";

          if (text === "/start") {
            if (adminUsernames.includes(currentUsername)) {
              await sendDailyReport(chatId);
            } else {
              sBot.sendMessage(chatId, "Kechirasiz, ushbu bot faqat statistika uchun mo'ljallangan.");
            }
            return;
          }
        } catch (err: any) {
          console.error("Stats Bot onMessage Error:", err.message);
        }
      });
    }

    // Handler for Registration Bot
    if (rBot) {
      console.log("[INIT] Setting up Registration Bot handlers...");
      rBot.on("message", async (msg) => {
        try {
          const chatId = msg.chat.id.toString();
          const stateRef = doc(db, "bot_states", chatId);
          const stateSnap = await getDoc(stateRef);
          const state = stateSnap.exists() ? stateSnap.data() || { step: "idle" } : { step: "idle" };

          // Handle shared contact (Phone number)
          if (msg.contact && state.step === "awaiting_phone") {
            const phoneNumber = normalizeBotPhone(msg.contact.phone_number);
            const newData = { ...state.data, phone: phoneNumber };
            await updateDoc(stateRef, { step: "awaiting_location", data: newData });
            rBot.sendMessage(chatId, "Rahmat! Telefon raqamingiz saqlandi.\n\nEndi doimiy yashash manzilingizni kiriting (Viloyat va tuman):", {
              reply_markup: { remove_keyboard: true }
            });
            return;
          }

          if (!msg.text) return;
          const text = msg.text;
          const currentUsername = msg.from?.username || "";

          // Handle /start command any time to reset
          if (text === "/start") {
            // For registration bot, /start always restarts registration
            await setDoc(stateRef, { step: "awaiting_name", data: {} });
            rBot.sendMessage(chatId, "Assalomu alaykum! Shahrisabz xalqaro tibbiyot texnikumining rasmiy botiga xush kelibsiz! ✨\n\nRo'yxatdan o'tish uchun ism familiyangizni kiriting:", {
              reply_markup: { remove_keyboard: true },
              parse_mode: "Markdown"
            });
            return;
          }

          // --- Flow Logic ---
          if (state.step === "awaiting_name") {
            const newData = { ...state.data, fullName: text };
            await updateDoc(stateRef, { step: "awaiting_phone", data: newData });
            rBot.sendMessage(chatId, "Rahmat! Endi telefon raqamingizni kiriting (Masalan: 90 123 45 67) yoki quyidagi tugma orqali yuboring:", {
              reply_markup: {
                keyboard: [[{ text: "📞 Raqamni yuborish", request_contact: true }]],
                one_time_keyboard: true,
                resize_keyboard: true
              }
            });
            return;
          }

          else if (state.step === "awaiting_phone") {
            const phoneNumber = normalizeBotPhone(text);
            const newData = { ...state.data, phone: phoneNumber };
            await updateDoc(stateRef, { step: "awaiting_location", data: newData });
            rBot.sendMessage(chatId, "Rahmat! Endi doimiy yashash manzilingizni kiriting (Viloyat va tuman):", {
               reply_markup: { remove_keyboard: true }
            });
            return;
          }

          else if (state.step === "awaiting_location") {
            const newData = { ...state.data, address: text };
            await updateDoc(stateRef, { step: "awaiting_direction", data: newData });
            rBot.sendMessage(chatId, "Qaysi yo'nalish bo'yicha ta'lim olishni xohlaysiz? Quyidagilardan birini tanlang:", {
              reply_markup: {
                inline_keyboard: [
                  [{ text: "Hamshiralik", callback_data: "dir_Hamshiralik" }, { text: "Feldsherlik", callback_data: "dir_Feldsherlik" }],
                  [{ text: "Stomatologiya", callback_data: "dir_Stomatologiya" }, { text: "Farmaseftika", callback_data: "dir_Farmaseftika" }]
                ]
              }
            });
            return;
          }

          else if (state.step === "awaiting_direction") {
            return;
          }

          else if (state.step === "confirming") {
            return;
          }

          // If it's a random message during questionnaire and not handled above
          else if (state.step === "idle" || !state.step) {
            const chatRef = doc(db, "chats", chatId);
            await setDoc(chatRef, {
              chatId,
              platform: "telegram",
              firstName: msg.from?.first_name || "Mijoz",
              lastName: msg.from?.last_name || "",
              username: msg.from?.username || "",
              lastMessage: msg.text,
              updatedAt: serverTimestamp(),
              unreadCount: increment(1),
            }, { merge: true });

            const messagesRef = collection(db, "chats", chatId, "messages");
            await addDoc(messagesRef, {
              text: msg.text,
              sender: "user",
              platform: "telegram",
              chatId,
              timestamp: serverTimestamp(),
            });
          }
        } catch (err: any) {
          console.error("Reg Bot onMessage Error:", err.message);
        }
      });

      // Handle Direction Selection and Confirmation
      rBot.on("callback_query", async (query) => {
        try {
          const chatId = query.message?.chat.id.toString();
          if (!chatId || !query.data) return;

          // Immediate answer to stop the loading spinner in Telegram
          try { rBot.answerCallbackQuery(query.id); } catch (e) {}

          const stateRef = doc(db, "bot_states", chatId);
          const stateSnap = await getDoc(stateRef);
          if (!stateSnap.exists()) return;
          const state = stateSnap.data() || {};

          if (query.data.startsWith("dir_")) {
            const direction = query.data.replace("dir_", "");
            const newData = { ...state.data, direction };
            await updateDoc(stateRef, { step: "confirming", data: newData });

            const summary = `Ma'lumotlaringiz:\n\n👤 Ism: ${newData.fullName}\n📍 Manzil: ${newData.address}\n📞 Tel: ${newData.phone}\n🎓 Yo'nalish: ${newData.direction}\n\nHammasi to'g'rimi?`;
            
            rBot.sendMessage(chatId, summary, {
              reply_markup: {
                inline_keyboard: [
                  [{ text: "✅ Yuborish", callback_data: "submit_lead" }],
                  [{ text: "❌ Qaytadan boshlash", callback_data: "restart_bot" }]
                ]
              }
            });
          }

          if (query.data === "restart_bot") {
            await setDoc(stateRef, { step: "awaiting_name", data: {} });
            rBot.sendMessage(chatId, "Qayta boshlaymiz.\n\nIsm familiangiz nima?");
          }

          if (query.data === "submit_lead") {
            const leadData = state.data;
            console.log(`[BOT] Submitting lead for ${chatId}`, leadData);
            
            // 1. Create Lead in Firestore
            await addDoc(collection(db, "leads"), {
              ...leadData,
              status: "new",
              platform: "telegram",
              source: `@${query.from.username || "noma'lum"}`,
              businessId: "shahrisabz",
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });

            // 2. Add as a consolidated message in Chat
            const chatRef = doc(db, "chats", chatId);
            const summaryText = `✅ Yangi ariza qoldirildi:\n\n👤 Ism: ${leadData.fullName}\n📍 Manzil: ${leadData.address}\n📞 Tel: ${leadData.phone}\n🎓 Yo'nalish: ${leadData.direction}`;
            
            await setDoc(chatRef, {
              chatId,
              platform: "telegram",
              firstName: query.from.first_name || "Mijoz",
              lastName: query.from.last_name || "",
              username: query.from.username || "",
              lastMessage: summaryText,
              businessId: "shahrisabz",
              updatedAt: serverTimestamp(),
              unreadCount: increment(1),
            }, { merge: true });

            const messagesRef = collection(db, "chats", chatId, "messages");
            await addDoc(messagesRef, {
              text: summaryText,
              sender: "user",
              platform: "telegram",
              chatId,
              timestamp: serverTimestamp(),
            });

            // 3. Reset bot state to idle
            await setDoc(stateRef, { step: "idle", data: {} });

            await rBot.sendMessage(chatId, "Rahmat! Arizangiz qabul qilindi. Tez orada operatorlarimiz bog'lanishadi.");
            
            // Send the contract file
            const contractPath = path.resolve(process.cwd(), "Shxtt_shartnoma.docx");
            console.log(`[BOT] Contract path: ${contractPath}`);
            
            if (fs.existsSync(contractPath)) {
              try {
                console.log(`[BOT] Sending document to ${chatId}...`);
                await rBot.sendDocument(chatId, fs.createReadStream(contractPath), {
                  caption: "Sizning shartnomangiz. Iltimos yuklab oling."
                });
                console.log(`[BOT] Document sent successfully to ${chatId}`);
              } catch (sendErr: any) {
                console.error(`[BOT] sendDocument Error: ${sendErr.message}`);
                await rBot.sendMessage(chatId, "Kechirasiz, shartnoma faylini yuborishda texnik xatolik yuz berdi.");
              }
            } else {
              console.warn(`[BOT] File NOT FOUND at ${contractPath}`);
              await rBot.sendMessage(chatId, "Kechirasiz, shartnoma fayli topilmadi.");
            }
          }
        } catch (err: any) {
          console.error("Reg Bot onCallbackQuery Error:", err.message);
        }
      });
    }
  };

  // setupBot(); // Moved down after middleware

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Global Error Handler at the bottom
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error("Global Error Handler:", err);
    res.status(err.status || 500).json({
      error: "Serverda ichki xatolik yuz berdi",
      message: err.message,
      path: req.path
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`>>> CRM SERVER READY ON PORT ${PORT} <<<`);
    setupBot();
  });
}

startServer().catch(err => console.error("FATAL:", err));
