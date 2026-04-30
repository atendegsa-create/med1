import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import axios from "axios";
import { readFileSync } from "fs";
import { GoogleGenAI } from "@google/genai";
import nodemailer from "nodemailer";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parsePort(value?: string) {
  if (!value) return null;
  const port = Number.parseInt(value, 10);
  if (Number.isNaN(port) || port <= 0 || port > 65535) return null;
  return port;
}

function getConfiguredPort() {
  const envPort = parsePort(process.env.PORT);
  if (envPort) return envPort;

  const portArgIndex = process.argv.findIndex((arg) => arg === "--port" || arg === "-p");
  if (portArgIndex !== -1) {
    const argPort = parsePort(process.argv[portArgIndex + 1]);
    if (argPort) return argPort;
  }

  return 3000;
}

// Global DB ref
let db: any = null;

async function getAdminDb(firebaseConfig: any) {
  const envProjectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
  const configProjectId = firebaseConfig.projectId;
  const configDbId = firebaseConfig.firestoreDatabaseId && !firebaseConfig.firestoreDatabaseId.includes("REPLACE_") ? firebaseConfig.firestoreDatabaseId : undefined;
  
  console.log(`[DB-DEBUG] Env Project: ${envProjectId}`);
  console.log(`[DB-DEBUG] Config Project: ${configProjectId}`);
  console.log(`[DB-DEBUG] Config DB: ${configDbId}`);

  // List of permutations to try
  const permutations = [
    { p: configProjectId, d: configDbId, label: "Config Project/Config DB" },
    { p: configProjectId, d: undefined, label: "Config Project/Default DB" },
    { p: configDbId, d: undefined, label: "Config DB as Project/Default DB" },
    { p: envProjectId, d: configDbId, label: "Env Project/Config DB" },
    { p: envProjectId, d: undefined, label: "Env Project/Default DB" },
    { p: undefined, d: undefined, label: "Auto-Discovery" }
  ].filter(perm => perm.p || perm.label === "Auto-Discovery");

  if (admin.apps.length > 0) {
    try {
      console.log(`[DB-INIT] Cleaning up existing apps...`);
      await Promise.all(admin.apps.map(app => app.delete()));
    } catch (e: any) {
      console.warn(`[DB-INIT] Cleanup failed: ${e.message}`);
    }
  }
  
  for (const perm of permutations) {
    try {
      console.log(`[DB-INIT] Attempting ${perm.label}: Project=${perm.p || 'AUTO'}, DB=${perm.d || '(default)'}`);
      const options: any = {};
      if (perm.p) options.projectId = perm.p;
      
      try {
        options.credential = admin.credential.applicationDefault();
      } catch (e) {}

      const appInstance = admin.initializeApp(options, `app-${Date.now()}`);
      const databaseRef = getFirestore(appInstance, perm.d);
      
      // Verification
      await databaseRef.collection('health').doc('check').get();
      console.log(`[DB-INIT] ✅ SUCCESS: ${perm.label}`);
      return databaseRef;
    } catch (err: any) {
      console.warn(`[DB-INIT] ❌ FAILED: ${perm.label} - ${err.message}`);
      // Cleanup for next permutation
      if (admin.apps.length > 0) {
        await admin.apps[admin.apps.length - 1].delete().catch(() => {});
      }
    }
  }

  console.error("🛑 ALL FIRESTORE INITIALIZATION PERMUTATIONS FAILED.");
  return null;
}

async function startServer() {
  // Load Firebase Config inside startServer
  let firebaseConfig: any = {};
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    firebaseConfig = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err: any) {
    console.warn("⚠️ firebase-applet-config.json não encontrado ou inválido:", err.message);
  }

  // Initialize DB and AWAIT it
  db = await getAdminDb(firebaseConfig);
  
  if (!db) {
      console.error("🛑 CRITICAL: Failed to initialize database. Some features will be unavailable.");
  }

  const PORT = getConfiguredPort();

  // Middlewares globais
  app.use(express.json({ limit: '50mb' }));
  app.use((req, res, next) => {
    // Necessario para fluxos OAuth com popup em navegadores com politicas mais restritivas
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    next();
  });
  
  // Logger de requisições aprimorado
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      // Log somente para API ou erros
      if (req.url.startsWith('/api') || res.statusCode >= 400) {
        console.log(`[API-LOG] ${req.method} ${req.url} ${res.statusCode} - ${duration}ms`);
      }
    });
    next();
  });

  // Rota de Health Check
  app.get("/api/health", (req, res) => {
    res.json({ 
      status: "ok", 
      timestamp: new Date().toISOString(), 
      db: !!db,
      project: db?.projectId || "unknown",
      envProject: process.env.GOOGLE_CLOUD_PROJECT || "not set"
    });
  });

  // --- ENDPOINT DE ENVIO DE E-MAIL (NODEMAILER) ---
  const enviarNotificacaoEmail = async (to: string, subject: string, htmlBody: string, contextId: string, tipo: string) => {
    try {
      const transporter = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: Number(process.env.EMAIL_PORT) || 465,
        secure: process.env.EMAIL_SECURE === "true",
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS,
        },
      });

      await transporter.sendMail({
        from: process.env.EMAIL_FROM || process.env.EMAIL_USER,
        to,
        subject,
        html: htmlBody
      });

      if (db) {
        await db.collection("notificacoes_enviadas").add({
          processo_id: contextId,
          cliente_email: to,
          tipo: tipo,
          assunto: subject,
          data_envio: new Date().toISOString(),
          status: "SUCESSO"
        });
      }
      return true;
    } catch (error: any) {
      console.error(`[EMAIL-SERVICE] Erro ao enviar e-mail ${tipo}:`, error.message);
      if (db) {
        await db.collection("notificacoes_enviadas").add({
          processo_id: contextId,
          cliente_email: to,
          tipo: tipo,
          data_envio: new Date().toISOString(),
          status: "ERRO",
          erro: error.message
        });
      }
      return false;
    }
  };

  app.post("/api/send-email", async (req, res) => {
    const { to, subject, html, text } = req.body;

    if (!to || !subject || (!html && !text)) {
      return res.status(400).json({ 
        success: false, 
        message: "Campos obrigatórios ausentes: to, subject, e (html ou text)." 
      });
    }

    try {
      const transporter = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: Number(process.env.EMAIL_PORT) || 465,
        secure: process.env.EMAIL_SECURE === "true",
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS,
        },
      });

      const mailOptions = {
        from: process.env.EMAIL_FROM || process.env.EMAIL_USER,
        to,
        subject,
        text,
        html,
      };

      const info = await transporter.sendMail(mailOptions);
      console.log(`[EMAIL-SERVICE] E-mail enviado para ${to}: ${info.messageId}`);
      
      res.json({ 
        success: true, 
        message: "E-mail enviado com sucesso!",
        messageId: info.messageId 
      });
    } catch (error: any) {
      console.error("[EMAIL-SERVICE] Erro ao enviar e-mail:", error.message);
      res.status(500).json({ 
        success: false, 
        message: "Falha ao enviar e-mail.",
        error: error.message 
      });
    }
  });

  // Novo endpoint: Atualizar status de processo com notificação por e-mail
  app.post("/api/admin/processos/:id/status", async (req, res) => {
    if (!db) return res.status(500).json({ error: "DB não inicializado" });
    const { id } = req.params;
    const { status, mensagemLog, enviarEmail } = req.body;

    try {
      const processRef = db.collection("processos").doc(id);
      const docSnap = await processRef.get();
      if (!docSnap.exists) return res.status(404).json({ error: "Processo não encontrado" });
      
      const processData = docSnap.data();
      const email = processData.cliente_email || processData.email;

      await processRef.update({
        status: status,
        ultima_atualizacao: new Date().toISOString(),
        logs: admin.firestore.FieldValue.arrayUnion({
          status: status,
          data: new Date().toISOString(),
          mensagem: mensagemLog || `Status alterado manualmente para ${status}`
        })
      });

      // Também sincronizar consulta pública
      await db.collection("consulta_publica").doc(id).set({
        status: status,
        ultima_atualizacao: new Date().toISOString(),
        logs: admin.firestore.FieldValue.arrayUnion({
          status: status,
          data: new Date().toISOString(),
          mensagem: mensagemLog || `Status alterado manualmente para ${status}`
        })
      }, { merge: true });

      if (enviarEmail && email) {
        const subject = `GSA - Atualização no Status do seu Processo`;
        const htmlBody = `
          <h1>Olá, ${processData.cliente_nome || 'Cliente'}!</h1>
          <p>O status do seu protocolo foi atualizado pelo nosso departamento responsável.</p>
          <p>Novo Status: <strong>${status}</strong></p>
          <p>Acesse o nosso portal para ver mais detalhes sobre o andamento.</p>
          <br>
          <p>Atenciosamente,<br>Equipe GSA</p>
        `;
        await enviarNotificacaoEmail(email, subject, htmlBody, id, "STATUS_UPDATE_EMAIL");
      }

      res.json({ success: true, message: "Status atualizado com sucesso" });
    } catch (error: any) {
      console.error("[API] Erro ao atualizar status:", error.message);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Novo endpoint: Listar logs de notificações com estatísticas
  app.get("/api/admin/notifications", async (req, res) => {
    if (!db) return res.status(500).json({ error: "DB não inicializado" });

    try {
      const snapshot = await db.collection("notificacoes_enviadas")
        .orderBy("data_envio", "desc")
        .limit(100)
        .get();
        
      const logs = snapshot.docs.map((doc: any) => ({
        id: doc.id,
        ...doc.data()
      }));

      // Calcular estatísticas básicas
      const total = logs.length;
      const sucessos = logs.filter(l => l.status === "SUCESSO").length;
      const erros = logs.filter(l => l.status === "ERRO").length;
      
      // Agrupar por tipo (simplificado)
      const porTipo: Record<string, number> = {};
      logs.forEach(l => {
        porTipo[l.tipo] = (porTipo[l.tipo] || 0) + 1;
      });
      
      res.json({ 
        success: true, 
        logs,
        stats: {
          total,
          sucessos,
          erros,
          porTipo
        }
      });
    } catch (error: any) {
      console.error("[API] Erro ao buscar logs de notificações:", error.message);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Helper: Gerador de NUP (GSA-ANO-SEQUENCIAL)
  async function generateNUP() {
    const year = new Date().getFullYear();
    const sequence = Math.floor(Math.random() * 9000) + 1000;
    return `GSA-${year}-${sequence.toString().padStart(4, '0')}`;
  }

  // Gatilho de Entrada: Criar Processo (Status: AGUARDANDO_PAGAMENTO)
  app.post("/api/processos/novo", async (req, res) => {
    console.log("[API] POST /api/processos/novo - Submetendo novo processo");
    const { cliente_id, tipo_acao, valor_causa, nome, documento, email, whatsapp } = req.body;
    
    // NUP só será gerado após pagamento da mediação (Level 3)
    const novoProcesso = {
      nup: null,
      cliente_id: cliente_id || null,
      cliente_nome: nome || "Cliente GSA",
      cliente_documento: documento ? String(documento).replace(/\D/g, '') : "",
      cliente_email: email || "",
      cliente_whatsapp: whatsapp || "",
      tipo_acao: tipo_acao || "Revisional Consignado",
      valor_causa: valor_causa ? Number(valor_causa) : 0,
      status: "LEAD_NOVO", // Fase Gratuita (Harmonizado com firestore.rules)
      data_abertura: new Date().toISOString()
    };

    if (db) {
      try {
        console.log("[API] Salvando no Firestore na coleção 'processos'...");
        const docRef = await db.collection('processos').add(novoProcesso);
        console.log("[API] Documento salvo com ID:", docRef.id);
        
        // Seed na tabela pública para permitir acompanhamento via NUP ou CPF no Portal
        const publicData = {
          nup: null,
          processo_id: docRef.id,
          cliente_documento: novoProcesso.cliente_documento,
          status: novoProcesso.status,
          ultima_atualizacao: novoProcesso.data_abertura,
          logs: [{
            status: novoProcesso.status,
            data: novoProcesso.data_abertura,
            mensagem: "Protocolo inicial de análise gratuita gerado."
          }]
        };

        console.log("[API] Criando registro na 'consulta_publica'...");
        await db.collection("consulta_publica").doc(docRef.id).set(publicData);

        res.json({
          success: true,
          processo: { id: docRef.id, ...novoProcesso },
          message: "Processo criado e salvo no Firestore."
        });
      } catch (error: any) {
        console.error("❌ Erro ao salvar processo no Firestore:", error);
        // Retornar detalhes do erro para facilitar diagnóstico se for permissão ou banco inexistente
        res.status(500).json({ 
          success: false, 
          error: "Erro ao salvar no banco de dados.",
          details: error.message,
          code: error.code
        });
      }
    } else {
      console.warn("[API] DB offline. Retornando sucesso mockado para fins de desenvolvimento.");
      res.json({
        success: true,
        processo: { id: `MOCK-${Date.now()}`, ...novoProcesso },
        message: "Processo registrado (modo simulação sem banco)."
      });
    }
  });

  // Gatilho de Auditoria: Simulação de análise Gemini
  app.post("/api/processos/:id/auditar", async (req, res) => {
    const { id } = req.params;
    const { taxa_juros } = req.body;

    const MARKET_LIMIT = 1.8;
    const viabilidade = taxa_juros > MARKET_LIMIT;

    let novoStatus = "TRIAGEM";
    let message = "Auditoria concluída. Taxa dentro da média.";

    if (viabilidade) {
      novoStatus = "NOTIFICACAO";
      message = "Viabilidade detectada! Processo movido para NOTIFICAÇÃO.";
    }

    if (db) {
      try {
        await db.collection('processos').doc(id).update({ status: novoStatus });
      } catch (error) {
        console.error("Erro ao atualizar status no Firestore:", error);
      }
    }

    res.json({
      success: true,
      novoStatus,
      message
    });
  });

  app.post("/api/audit-rx", express.json(), (req, res) => {
    const { clientName, bankName, interestRate, installmentValue, totalInstallments } = req.body;
    
    const MARKET_AVERAGE = 1.8;
    const isAbusive = interestRate > MARKET_AVERAGE;
    
    let message = "";
    if (isAbusive) {
      message = `Olá, *${clientName}*! Tudo bem?\n\n` +
                `Sou da *Câmara GSA* e acabamos de concluir a auditoria do seu extrato do banco *${bankName}*.\n\n` +
                `🚨 *Identificamos uma irregularidade:* A taxa aplicada no seu consignado é de *${interestRate}% a.m.*, ` +
                `sendo que a média permitida para este contrato é de aproximadamente *${MARKET_AVERAGE}% a.m.*\n\n` +
                `Isso significa que você está pagando juros abusivos. Com a nossa mediação, podemos buscar a redução dessa parcela ` +
                `e até a restituição de valores pagos a mais.\n\n` +
                `Podemos agendar uma breve chamada para eu te explicar como funciona o protocolo de conciliação?`;
    }

    res.json({
      isAbusive,
      identifiedRate: interestRate,
      marketAverage: MARKET_AVERAGE,
      whatsappMessage: message || "Taxa dentro da média."
    });
  });

  // Fluxo Financeiro: Checkout da TAP
  app.post("/api/checkout/tap", express.json(), (req, res) => {
    const { processId, clientId } = req.body;
    const TAP_VALUE = 347.00;

    // Simulação de integração com Gateway (Asaas/Iugu)
    const host = req.headers.host || "72hrs.info";
    const paymentLink = `https://checkout.${host}/pay/${processId}`;
    
    res.json({
      success: true,
      amount: TAP_VALUE,
      paymentLink,
      message: "Link de pagamento gerado com sucesso."
    });
  });

  // Webhook para confirmação de pagamento (Simulado)
  app.post("/api/webhooks/payment", (req, res) => {
    const { event, paymentId, processId, status } = req.body;

    if (event === "PAYMENT_CONFIRMED" && status === "APPROVED") {
      // Lógica de Negócio: Liberar Citação
      // 1. Atualizar status do pagamento no Firestore
      // 2. Mudar fase do processo de 'triagem' para 'citacao'
      // 3. Notificar conciliador
      console.log(`Pagamento aprovado para o processo ${processId}. Liberando Citação.`);
    }

    res.status(200).send("OK");
  });

  // Tabela de Preços Controlada pelo Backend (Evita Price Tampering)
  const PRICES: Record<string, number> = {
    "1": 17.00,  // Desbloqueio da Análise Inicial (Resultados Básicos)
    "2": 47.00,  // Emissão do Laudo Pericial em PDF
    "3": 297.00, // Taxa Administrativa Processual (Mediação)
    "LIMPA_NOME": 97.00, // Taxa de ativação do protocolo Limpa Nome Quiz
    // Pricing lib PROPOSTAS
    "ate50_vista": 697.00,
    "ate50_entrada": 197.00,
    "50a100_vista": 997.00,
    "50a100_entrada": 247.00,
    "100a150_vista": 1497.00,
    "100a150_entrada": 397.00,
    "acima150_vista": 1997.00,
    "acima150_entrada": 497.00,
    "diagnostico": 47.00,
    "atendimento": 24.90
  };

  app.post("/api/create-payment", async (req, res) => {
    const { plano, faixa, nome, email, whatsapp } = req.body;
    
    // Improved fallback email and naming
    const cleanEmail = (email && email.includes('@')) ? email : `cliente.${Date.now()}@caixadepandora.com.br`;
    const cleanNome = (nome || "Cliente GSA").trim();
    const priceKey = (plano === 'diagnostico' || plano === 'atendimento') ? plano : `${faixa}_${plano}`;
    const valor = PRICES[priceKey] || 97.00;
    const processoId = `LN-${Math.floor(100000 + Math.random() * 900000)}`;

    console.log(`[API] Initing create-payment for ${cleanNome} (${cleanEmail}) - Valor: ${valor}, Plano: ${plano}`);

    try {
      let activeGateway = "mercadopago";
      let mpToken = (process.env.MP_ACCESS_TOKEN || "").trim();
      let asaasKey = (process.env.ASAAS_API_KEY || "").trim();

      if (db) {
        try {
          const configDoc = await db.collection("config").doc("tracking").get();
          if (configDoc.exists) {
            const configData = configDoc.data();
            if (configData?.activeGateway) activeGateway = configData.activeGateway;
            const mpKeyFromDb = configData?.mercadoPagoKey || configData?.mp_access_token;
            const asKeyFromDb = configData?.asaasKey || configData?.asaas_api_key;
            if (mpKeyFromDb) mpToken = mpKeyFromDb.trim();
            if (asKeyFromDb) asaasKey = asKeyFromDb.trim();
          }
        } catch (configErr: any) {
          console.warn("[API] Error reading config from Firestore (falling back to ENV):", configErr.message);
        }
      }

      console.log(`[API] Using Gateway: ${activeGateway}`);

      // Simulation mode if key missing
      const isPlaceholder = (k: string) => !k || k.includes("TODO") || k.includes("YOUR") || k.length < 15;
      
      if (activeGateway === "simulado" || (activeGateway === "mercadopago" && isPlaceholder(mpToken)) || (activeGateway === "asaas" && isPlaceholder(asaasKey))) {
        console.log("[API] Simulation mode active for payment.");
        return res.json({
          id: processoId,
          qrCode: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          copiaECola: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
          status: "pending"
        });
      }

      if (activeGateway === "mercadopago") {
        const idempotencyKey = `idemp-${processoId}-${Date.now()}`;
        console.log(`[API] MP Request - Amount: ${valor}, Idempotency: ${idempotencyKey}`);
        
        const mpResponse = await axios.post("https://api.mercadopago.com/v1/payments", {
          transaction_amount: valor,
          description: `GSA - Protocolo Limpa Nome (${plano})`,
          payment_method_id: "pix",
          payer: { 
            email: cleanEmail, 
            first_name: cleanNome.split(' ')[0],
            last_name: cleanNome.split(' ').slice(1).join(' ') || "GSA"
          },
          external_reference: processoId
        }, {
          headers: { 
            Authorization: `Bearer ${mpToken}`,
            'X-Idempotency-Key': idempotencyKey
          }
        });

        const transactionData = mpResponse.data.point_of_interaction.transaction_data;
        
        // Save to DB
        if (db) {
          try {
            await db.collection("processos").doc(processoId).set({
              status: "PENDING",
              valor,
              nome: cleanNome,
              email: cleanEmail,
              whatsapp: whatsapp || "",
              plano,
              faixa,
              paymentId: mpResponse.data.id,
              gateway: "mercadopago",
              createdAt: new Date().toISOString()
            });
          } catch (dbErr: any) {
            console.error("[API] Firestore error saving process (MP):", dbErr.message);
          }
        }

        return res.json({
          id: processoId,
          qrCode: transactionData.qr_code_base64,
          copiaECola: transactionData.qr_code,
          status: "pending"
        });
      }

      if (activeGateway === "asaas") {
        const isSandbox = asaasKey.startsWith('$aach_');
        const asaasUrl = isSandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3";
        const asaasHeaders = { "access_token": asaasKey };

        // 1. Create or find customer 
        let customerId;
        try {
          const cSearch = await axios.get(`${asaasUrl}/customers?email=${encodeURIComponent(cleanEmail)}`, { headers: asaasHeaders });
          if (cSearch.data.data && cSearch.data.data.length > 0) {
            customerId = cSearch.data.data[0].id;
          } else {
            console.log(`[API] Creating Asaas customer: ${cleanEmail}`);
            const cNew = await axios.post(`${asaasUrl}/customers`, {
              name: cleanNome,
              email: cleanEmail,
              mobilePhone: (whatsapp || "").replace(/\D/g, '')
            }, { headers: asaasHeaders });
            customerId = cNew.data.id;
          }
        } catch (err: any) {
          console.error("Asaas Customer Error:", err.response?.data || err.message);
          // If we can't create customer, we can't create payment
          throw new Error(`Falha ao criar cliente no Asaas: ${JSON.stringify(err.response?.data || err.message)}`);
        }

        // 2. Create payment
        const asaasResponse = await axios.post(`${asaasUrl}/payments`, {
          customer: customerId,
          billingType: "PIX",
          value: valor,
          dueDate: new Date(Date.now() + 86400000).toISOString().split('T')[0], // tomorrow
          description: `GSA - Protocolo Limpa Nome (${plano})`,
          externalReference: processoId
        }, { headers: asaasHeaders });

        const paymentId = asaasResponse.data.id;
        
        // 3. Get PIX details
        const pixData = await axios.get(`${asaasUrl}/payments/${paymentId}/pixQrCode`, { headers: asaasHeaders });

        // Save to DB
        if (db) {
          try {
            await db.collection("processos").doc(processoId).set({
              status: "PENDING",
              valor,
              nome: cleanNome,
              email: cleanEmail,
              whatsapp: whatsapp || "",
              plano,
              faixa,
              paymentId,
              gateway: "asaas",
              createdAt: new Date().toISOString()
            });
          } catch (dbErr: any) {
            console.error("[API] Firestore error saving process (Asaas):", dbErr.message);
          }
        }

        return res.json({
          id: processoId,
          qrCode: pixData.data.encodedImage,
          copiaECola: pixData.data.payload,
          status: "pending"
        });
      }

      res.status(500).json({ error: "Gateway logic not fully implemented for this route." });
    } catch (error: any) {
      const errorData = error.response?.data || error.message;
      console.error("Create payment error details:", JSON.stringify(errorData, null, 2));
      res.status(500).json({ error: "Erro ao gerar pagamento.", details: errorData });
    }
  });

  app.get("/api/payment-status", async (req, res) => {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: "ID obrigatório" });

    try {
      if (db) {
        const processDoc = await db.collection("processos").doc(id).get();
        if (processDoc.exists) {
          const data = processDoc.data();
          if (data.status === "APPROVED" || data.status === "CONFIRMED" || data.status === "PAGO") {
            return res.json({ status: "CONFIRMED" });
          }
        }
      }
      return res.json({ status: "PENDING" });
    } catch (error: any) {
      console.error("[API] Error in payment-status:", error.message);
      // If we get permission denied here, it means the db reference is still borked
      if (error.message.includes("PERMISSION_DENIED") && db) {
         console.warn("[API] Permission denied in route. Attempting emergency DB fallback for future requests.");
         // Note: this is a bit hacky as it changes global state during a request
         // But it might recover the app.
         db = getFirestore(admin.app()); 
      }
      return res.status(500).json({ status: "ERROR", message: error.message });
    }
  });

  // Geração de PIX Multiplexada (Mercado Pago ou Asaas)
  app.post("/api/analyze", async (req, res) => {
    const { tipo, valor, provas, urgencia, descricao, nome, cpf, email, whatsapp, analysis: clientAnalysis, quizScore, tempo, tentou_resolver, situacao_atual, objetivo, solucao_justa, provasBase64 } = req.body;

    if (!descricao || !email) {
      return res.status(400).json({ error: "Descrição e email são obrigatórios." });
    }

    const cleanCpf = cpf ? String(cpf).replace(/\D/g, '') : "";

    try {
      let finalAnalysis = clientAnalysis;

      // 1. AI Analysis fallback to backend if not provided by client, or just do it here
      try {
        const apiKey = process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.trim() : "";
        if (apiKey) {
            const genAI = new GoogleGenAI({ apiKey });
            
            const promptText = `Analise o seguinte conflito jurídico/financeiro para uma câmara de mediação:
            Lead: ${nome}
            Tipo: ${tipo}
            Tempo: ${tempo || 'Não informado'}
            Tentativas Anteriores: ${tentou_resolver || 'Não informado'}
            Situação Atual: ${situacao_atual || 'Não informado'}
            Valor envolvido: R$ ${valor || '0'}
            Objetivo: ${objetivo || 'Não informado'}
            Solução Justa: ${solucao_justa || 'Não informado'}
            Urgência: ${urgencia || 'Não informado'}
            Descrição / Mensagem: ${descricao}
            Score Prévio Estimado: ${quizScore || 50}
            Documentos e Provas Anexadas: ${provasBase64 && provasBase64.length > 0 ? provasBase64.length + " arquivos lidos" : "Nenhum arquivo enviado."}
            
            Retorne APENAS um JSON no formato:
            {
              "score": (número de 0 a 100 indicando viabilidade - se arquivos comprobatórios foram enviados, aumente suas chances),
              "level": "Alto", "Médio" ou "Baixo",
              "strategy": "Um parecer técnico completo sugerindo a melhor estratégia (cite as provas fornecidas, analise os cálculos ou imagens, se houver)"
            }`;

            const contents: any[] = [promptText];
            
            if (provasBase64 && provasBase64.length > 0) {
              provasBase64.forEach((b64: string) => {
                const match = b64.match(/^data:(.+);base64,(.+)$/);
                if (match) {
                  const mimeType = match[1];
                  const data = match[2];
                  contents.push({ inlineData: { data, mimeType } });
                }
              });
            }

            const aiResult = await genAI.models.generateContent({
              model: "gemini-1.5-pro", // use pro for better reasoning on images/docs
              contents
            });
            const text = aiResult.text;
            const cleanedText = text.replace(/```json|```/g, '').trim();
            finalAnalysis = JSON.parse(cleanedText);
        } else {
            console.warn("⚠️ GEMINI_API_KEY não configurada. Usando fallback de análise.");
            if (!finalAnalysis) {
               finalAnalysis = { score: quizScore || 50, level: 'Baixo', strategy: 'Negociação sugerida baseada em análise técnica preliminar.' };
            }
        }
      } catch (aiError) {
        console.error("Backend AI Error:", aiError);
        if (!finalAnalysis) {
           finalAnalysis = { score: quizScore || 50, level: 'Baixo', strategy: 'Negociação sugerida baseada em análise técnica preliminar.' };
        }
      }

      // 2. Persist to Firestore (Lead)
      let leadId = `LEAD-${Date.now()}`;
      if (db) {
        const payload = Object.fromEntries(Object.entries({
          nome,
          email,
          whatsapp,
          cpf: cleanCpf,
          tipo,
          valor,
          provas,
          urgencia,
          descricao,
          analysis: finalAnalysis,
          status: "ANALISADO",
          createdAt: new Date().toISOString(),
          logs: [
            { status: 'ACESSO_SISTEMA_COMERCIAL', data: new Date(Date.now() - 15 * 60000).toISOString() },
            { status: 'QUIZ_FINALIZADO', data: new Date(Date.now() - 5 * 60000).toISOString() },
            { status: 'ANALISE_IA_REALIZADA', data: new Date().toISOString() }
          ]
        }).filter(([_, v]) => v !== undefined));

        try {
            const leadRef = await db.collection("leads").add(payload);
            leadId = leadRef.id;

            // --- Automação: E-mail de Boas-Vindas ---
            if (email) {
              const welcomeSubject = "GSA - Sua Análise foi Iniciada!";
              const welcomeHtml = `
                <h1>Olá, ${nome || 'Cliente'}!</h1>
                <p>Recebemos seus dados para a análise de viabilidade técnica/jurídica.</p>
                <p>Nossa inteligência artificial está processando suas informações e o resultado preliminar será liberado assim que o sistema confirmar o processamento.</p>
                <p>Você pode acompanhar tudo pelo nosso portal usando seu CPF.</p>
                <br>
                <p>Atenciosamente,<br>Equipe GSA</p>
              `;
              // Non-blocking email sending
              enviarNotificacaoEmail(email, welcomeSubject, welcomeHtml, leadId, "WELCOME_EMAIL");
            }
        } catch (dbErr) {
            console.error("Erro ao salvar lead no Firebase Admin:", dbErr);
        }
      }

      // 3. Obter Configurações de Pagamento do Firestore
      let checkoutUrl = "#";
      let manualPaymentFallback = "#";
      let asaasKey = (process.env.ASAAS_API_KEY || "").trim();
      let mercadoPagoKey = (process.env.MP_ACCESS_TOKEN || "").trim();
      let activeGateway = "mercadopago";
      let taxaValor = 47.00;
      let pixInfo: any = null;

      if (db) {
         try {
             const configDoc = await db.collection("config").doc("tracking").get();
             if (configDoc.exists) {
                 const data = configDoc.data();
                 if (data.asaasKey) asaasKey = data.asaasKey.trim();
                 if (data.mercadoPagoKey) mercadoPagoKey = data.mercadoPagoKey.trim();
                 if (data.activeGateway) activeGateway = data.activeGateway;
                 if (data.valorTaxaAnaliseOnline) taxaValor = parseFloat(data.valorTaxaAnaliseOnline) || 47.00;
                 if (data.paymentLink47) manualPaymentFallback = data.paymentLink47.trim();
             }
         } catch(e) {
             console.log("Could not load config", e);
         }
      }
      
      const isPlaceholder = (k: string) => {
        if (!k) return true;
        const normalized = k.toLowerCase().trim();
        return normalized === "" || 
               normalized === "mp_access_token" ||
               normalized === "asaas_api_key" ||
               normalized === "undefined" ||
               normalized === "null" ||
               normalized.includes("todo_") || 
               normalized === "todo" || 
               normalized === "chave_aqui" ||
               normalized === "my_access_token" ||
               k.length < 15;
      };

      const hasMP = !isPlaceholder(mercadoPagoKey);
      const hasAsaas = !isPlaceholder(asaasKey);

      // 4. Integrar com o Gateway Ativo
      if (activeGateway === "simulado" || (activeGateway === "mercadopago" && !hasMP) || (activeGateway === "asaas" && !hasAsaas)) {
        // Fallback Simulacro (Garante que a UI de pagamento não quebre se não houver gateway produtivo)
        pixInfo = {
          payload: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
          qrCodeBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
        };
        checkoutUrl = "#simulado";
      } else if (activeGateway === "asaas" && hasAsaas) {
        const isSandbox = asaasKey.startsWith('$aach_');
        const asaasBaseUrl = isSandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3";
        const headers = { "access_token": asaasKey };

        try {
          // Find or create customer
          let customerId = "";
          const customerSearch = await axios.get(`${asaasBaseUrl}/customers?email=${encodeURIComponent(email)}`, { headers });
          if (customerSearch.data.data && customerSearch.data.data.length > 0) {
            customerId = customerSearch.data.data[0].id;
          } else {
            const customerCreate = await axios.post(`${asaasBaseUrl}/customers`, {
              name: nome || "Lead GSA",
              email: email,
              cpfCnpj: cleanCpf,
              mobilePhone: whatsapp || ""
            }, { headers });
            customerId = customerCreate.data.id;
          }

          // Create payment
          const paymentResponse = await axios.post(`${asaasBaseUrl}/payments`, {
            customer: customerId,
            billingType: "PIX",
            value: taxaValor,
            dueDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
            description: "GSA Câmara - Diagnóstico de Viabilidade Jurídica",
            externalReference: leadId
          }, { headers });
          
          checkoutUrl = paymentResponse.data.invoiceUrl;
          
          try {
            const pixRes = await axios.get(`${asaasBaseUrl}/payments/${paymentResponse.data.id}/pixQrCode`, { headers });
            if (pixRes.data && pixRes.data.payload) {
              pixInfo = {
                payload: pixRes.data.payload,
                qrCodeBase64: pixRes.data.encodedImage
              };
            }
          } catch (pixErr) {
             console.error("Erro ao buscar QR code PIX (Asaas):", pixErr);
          }
        } catch (payErr: any) {
          console.error("Erro na integração Asaas:", payErr.response?.data || payErr.message);
          // Fallback para simulado se falhar para não quebrar UI
          pixInfo = {
            payload: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
            qrCodeBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
          };
          checkoutUrl = "#simulado";
        }
      } else if (activeGateway === "mercadopago" && hasMP) {
         try {
             const mpResponse = await axios.post("https://api.mercadopago.com/v1/payments", {
                transaction_amount: taxaValor,
                description: "GSA Câmara - Diagnóstico de Viabilidade Jurídica",
                payment_method_id: "pix",
                installments: 1,
                payer: {
                    email: email,
                    first_name: nome || "Lead",
                    ...(cleanCpf ? {
                      identification: {
                        type: cleanCpf.length === 14 ? "CNPJ" : "CPF",
                        number: cleanCpf
                      }
                    } : {})
                },
                external_reference: leadId
             }, {
                headers: { Authorization: `Bearer ${mercadoPagoKey}` }
             });
             
             if (mpResponse.data && mpResponse.data.point_of_interaction && mpResponse.data.point_of_interaction.transaction_data) {
                 pixInfo = {
                     payload: mpResponse.data.point_of_interaction.transaction_data.qr_code,
                     qrCodeBase64: mpResponse.data.point_of_interaction.transaction_data.qr_code_base64
                 };
             }
             checkoutUrl = mpResponse.data.ticket_url || checkoutUrl;
         } catch(payErr: any) {
             console.error("Erro na integração Mercado Pago (/v1/payments):", payErr.response?.data || payErr.message);
             // Tenta fallback para preference
             try {
                const preResp = await axios.post("https://api.mercadopago.com/checkout/preferences", {
                   items: [{ title: "Diagnóstico", quantity: 1, currency_id: "BRL", unit_price: taxaValor }],
                   payer: { email: email }, external_reference: leadId
                }, { headers: { Authorization: `Bearer ${mercadoPagoKey}` }});
                checkoutUrl = preResp.data.init_point;
             } catch (fallbackErr) {
                 console.error("Fallback MP error", fallbackErr);
                  // Fallback para simulado se falhar
                  pixInfo = {
                    payload: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
                    qrCodeBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
                  };
                  checkoutUrl = "#simulado";
             }
         }
      }

      // Check if fallback URL is needed
      if ((!checkoutUrl || checkoutUrl === "#") && manualPaymentFallback && manualPaymentFallback !== "#") {
          checkoutUrl = manualPaymentFallback;
      }
      
      if (!pixInfo) {
          pixInfo = {
            payload: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
            qrCodeBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
          };
          checkoutUrl = checkoutUrl || "#simulado";
      }

      // Update lead with checkoutUrl
      if (db && leadId) {
         try {
             await db.collection("leads").doc(leadId).update({
                 checkoutUrl: checkoutUrl,
                 pixPayload: pixInfo?.payload || "",
                 pixQrCode: pixInfo?.qrCodeBase64 || ""
             });
         } catch(updateErr) {
             console.error("Could not update lead with checkout information:", updateErr);
         }
      }

      res.json({
        success: true,
        analysis: finalAnalysis,
        checkoutUrl,
        leadId,
        pixInfo
      });

    } catch (error: any) {
      console.error("Erro em /api/analyze:", error);
      res.status(500).json({ error: "Falha ao processar análise." });
    }
  });

  app.post("/api/pix", async (req, res) => {
    let activeGateway = "mercadopago"; // Escopo externo para o catch
    let mpToken = (process.env.MP_ACCESS_TOKEN || "").trim();
    let asaasKey = (process.env.ASAAS_API_KEY || "").trim();

    try {
      const { descricao, processoId, level, email, nome, cpfCnpj, whatsapp, tipo } = req.body;

      const cleanEmail = String(email || "").trim().toLowerCase();
      const cleanNome = String(nome || "Cliente GSA").trim();
      const cleanCpfCnpj = String(cpfCnpj || "").replace(/\D/g, '');
      const cleanWhatsapp = String(whatsapp || "").replace(/\D/g, '');

      // SEGURANÇA: O valor NUNCA deve vir do frontend para evitar manipulação (Price Tampering)
      // Se vier 'tipo', tentamos mapear, caso contrário usa o 'level'
      const priceKey = tipo === 'LIMPA_NOME_DESCONTO' ? 'LIMPA_NOME' : String(level);
      const valor = PRICES[priceKey] || 17.00;

      if (!processoId) {
        return res.status(400).json({ error: "processoId é obrigatório." });
      }

      if (!cleanEmail || !cleanEmail.includes("@")) {
        return res.status(400).json({ error: "Email inválido", detail: "Por favor, informe um email válido." });
      }

      // Recupera configuração do Firestore (atualiza as chaves do escopo externo)
      if (db) {
        try {
          console.log(`[PAYMENT-INIT] Lendo config do Firestore: config/tracking em DB ${db._databaseId || 'default'}`);
          const configDoc = await db.collection("config").doc("tracking").get();
          if (configDoc.exists) {
            const configData = configDoc.data();
            
            // Log detalhado para diagnóstico
            console.log(`[PAYMENT-INIT] Config carregada com sucesso.`);

            if (configData?.activeGateway) {
              activeGateway = configData.activeGateway;
            }
            
            const mpKeyFromDb = configData?.mercadoPagoKey || configData?.mp_access_token || configData?.mp_token;
            const asKeyFromDb = configData?.asaasKey || configData?.asaas_api_key || configData?.asaasApiKey;

            if (mpKeyFromDb && mpKeyFromDb.trim() !== "" && mpKeyFromDb.length > 20) {
              mpToken = mpKeyFromDb.trim();
            }
            if (asKeyFromDb && asKeyFromDb.trim() !== "" && asKeyFromDb.length > 10) {
              asaasKey = asKeyFromDb.trim();
            }
          } else {
            console.warn("[PAYMENT-INIT] Documento config/tracking não existe. Usando env vars.");
          }
        } catch (dbErr: any) {
          console.error("❌ Falha crítica ao acessar Firestore Admin:", dbErr.message);
          if (dbErr.code === 7 || dbErr.message.includes("PERMISSION_DENIED")) {
            console.error("💡 Dica: Verifique se a conta de serviço do Cloud Run tem as permissões 'Cloud Datastore User' no projeto.");
          }
          // Fallback: Manteremos o que já está nas env vars
        }
      }

      // Limpeza e normalização de tokens
      const normalize = (k: string) => {
        if (!k) return "";
        let val = k.trim();
        if (val.toLowerCase().startsWith("bearer ")) val = val.substring(7).trim();
        return val;
      };

      mpToken = normalize(mpToken);
      asaasKey = normalize(asaasKey);

      const isPlaceholder = (k: string) => {
        if (!k) return true;
        const normalized = k.toLowerCase().trim();
        return normalized === "" || 
               normalized === "undefined" ||
               normalized === "null" ||
               normalized.includes("todo_") || 
               normalized === "todo" || 
               normalized === "chave_aqui" ||
               normalized === "my_access_token" ||
               normalized.includes("seu_token") ||
               normalized.includes("your_token") ||
               normalized.includes("token_aqui") ||
               k.length < 15;
      };
      
      const hasMP = !isPlaceholder(mpToken);
      const hasAsaas = !isPlaceholder(asaasKey);

      console.log(`[PAYMENT-CHECK] Gateway: ${activeGateway} | MP_Valid: ${hasMP} | AS_Valid: ${hasAsaas}`);
      
      // Validação do gateway selecionado - SEM FALLBACK SILENCIOSO
      // Se o usuário escolheu um gateway, ele deve estar configurado.
      if (activeGateway === "asaas" && !hasAsaas) {
        return res.status(400).json({ 
          error: "Checkout Asaas Indisponível", 
          detail: "Você selecionou o gateway Asaas, mas a API Key não foi configurada ou é inválida no Painel Admin.",
          diagnostics: { activeGateway, hasMP, hasAsaas }
        });
      }
      
      if (activeGateway === "mercadopago" && !hasMP) {
        return res.status(400).json({ 
          error: "Checkout Mercado Pago Indisponível", 
          detail: "Você selecionou o gateway Mercado Pago, mas o Access Token não foi configurado ou é inválido no Painel Admin.",
          diagnostics: { activeGateway, hasMP, hasAsaas }
        });
      }

      console.log(`[PAYMENT-EXEC] Iniciando checkout via ${activeGateway} para processo ${processoId}`);

      // LÓGICA SIMULADA
      if (activeGateway === "simulado") {
        console.log("Processando pagamento em modo SIMULADO.");
        return res.json({
          qr_code: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
          qr_code_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", 
          payment_id: `SIM-${Math.floor(Math.random() * 1000000)}`,
          payment_url: "#",
          status: "pending",
          isSimulated: true,
          gateway: "simulado"
        });
      }

      // LÓGICA ASAAS
      if (activeGateway === "asaas") {
        if (!hasAsaas) {
          return res.status(400).json({
            error: "Gateway Asaas não configurado.",
            detail: "Vá em 'Configurações' no Painel Admin e insira seu Access Token do Asaas (API Key) para gerar cobranças reais."
          });
        }

        const trimmedKey = asaasKey.trim();
        const asaasHeaders = { "access_token": trimmedKey };
        // Sandbox keys in Asaas usually start with $aach_. Production keys often start with $ or are just hashes.
        const isAsaasSandbox = trimmedKey.startsWith('$aach_');
        const asaasBaseUrl = isAsaasSandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3";
        
        console.log(`[ASAAS] Key starts with: ${trimmedKey.substring(0, 6)}...`);
        console.log(`[ASAAS] Utilizando ambiente: ${isAsaasSandbox ? "SANDBOX" : "PRODUÇÃO"}`);

        // 1. Criar/Buscar Cliente
        let customerId = "";
        try {
          console.log(`[ASAAS] Searching customer: ${cleanEmail}`);
          const customerSearch = await axios.get(`${asaasBaseUrl}/customers?email=${encodeURIComponent(cleanEmail)}`, { 
            headers: asaasHeaders,
            timeout: 10000 // 10s timeout
          });
          
          if (customerSearch.data.data && customerSearch.data.data.length > 0) {
            customerId = customerSearch.data.data[0].id;
          } else {
            console.log(`[ASAAS] Creating new customer: ${cleanEmail}`);
            const customerCreate = await axios.post(`${asaasBaseUrl}/customers`, {
              name: cleanNome,
              email: cleanEmail,
              cpfCnpj: cleanCpfCnpj,
              mobilePhone: cleanWhatsapp
            }, { 
              headers: asaasHeaders,
              timeout: 10000 
            });
            customerId = customerCreate.data.id;
          }
        } catch (custErr: any) {
          console.error("Erro ao gerenciar cliente no Asaas:", custErr.response?.data || custErr.message);
          const errors = custErr.response?.data?.errors;
          const detail = Array.isArray(errors) ? errors.map((e: any) => e.description).join("; ") : (custErr.response?.data?.description || "Falha na conexão com o gateway de pagamento.");
          return res.status(400).json({
            error: "Erro no Gateway Asaas",
            detail: detail
          });
        }

        // 2. Criar Pagamento Pix
        console.log(`[ASAAS] Creating payment for ${customerId} - Value: ${valor}`);
        const paymentResponse = await axios.post(`${asaasBaseUrl}/payments`, {
          customer: customerId,
          billingType: "PIX",
          value: Number(valor),
          dueDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
          description: String(descricao || "Câmara GSA - Auditoria Pericial"),
          externalReference: `${processoId}_${level || 1}`,
          notificationDisabled: false,
        }, { 
          headers: asaasHeaders,
          timeout: 12000 
        });

        const paymentId = paymentResponse.data.id;

        // 3. Obter QR Code (Opcional, se falhar usamos o link da fatura)
        let qrCode = null;
        let qrCodeBase64 = null;
        
        try {
          console.log(`[ASAAS] Getting QR Code for ${paymentId}`);
          const qrCodeResponse = await axios.get(`${asaasBaseUrl}/payments/${paymentId}/pixQrCode`, { 
            headers: asaasHeaders,
            timeout: 8000 
          });
          qrCode = qrCodeResponse.data.payload;
          qrCodeBase64 = qrCodeResponse.data.encodedImage;
        } catch (qrErr) {
          console.warn(`[ASAAS] Não foi possível obter o QR Code PIX diretamente. O cliente usará o link da fatura.`);
        }

        return res.json({
          qr_code: qrCode,
          qr_code_base64: qrCodeBase64,
          payment_id: paymentId,
          payment_url: paymentResponse.data.invoiceUrl, // Link do Asaas (Fatura)
          status: "pending",
          gateway: "asaas"
        });
      }

      // LÓGICA MERCADO PAGO (Fallback final)
      const isValidMPFormat = hasMP && (mpToken.startsWith("APP_USR-") || mpToken.startsWith("TEST-") || mpToken.length > 50);
      
      if (!isValidMPFormat) {
        console.warn("[PIX] No gateway configured. Returning SIMULATED QR CODE for testing.");
        return res.json({
          qr_code: "00020101021226850014br.gov.bcb.pix0123simulado-gsa-pix-code-1234567890",
          qr_code_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          payment_id: `SIM-${Date.now()}`,
          payment_url: "#simulado",
          status: "pending",
          gateway: "simulacao",
          is_simulation: true
        });
      }

      // Dados do pagador MP
      const payerEmail = cleanEmail || "cliente@gsa.com.br";
      const nameParts = cleanNome.split(/\s+/);
      const firstName = nameParts[0] || "Cliente";
      const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : "GSA";

      const mpHeaders = {
        "Authorization": `Bearer ${mpToken.trim()}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": `IDEMP-${processoId}-${level}-${Date.now()}`
      };

      // Construção robusta da Notification URL
      let notificationUrl = process.env.WEBHOOK_URL || "";
      if (!notificationUrl) {
        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        
        // No Mercado Pago, a URL de notificação DEVE ser um domínio público válido (não localhost).
        // Se estivermos em ambiente de desenvolvimento (preview), omitimos a URL para evitar o erro de validação do MP.
        // O MP retorna erro se a URL não for 'resolvível' publicamente.
        const isLocalhost = host?.includes("localhost") || host?.includes("127.0.0.1") || host?.includes(".run.app") === false;
        
        if (host && !isLocalhost) {
          notificationUrl = `${protocol}://${host}/api/webhooks/mercadopago`;
        }
      }

      console.log(`[MP] Enviando requisição para Mercado Pago... Token Prefix: ${mpToken.substring(0, 8)}... (Total: ${mpToken.length})`);
      console.log(`[MP] Payer Email: ${cleanEmail}`);
      console.log(`[MP] Notification URL: ${notificationUrl || "OMITIDA (Ambiente de Desenvolvimento)"}`);

      const mpPayload: any = {
        transaction_amount: Number(valor),
        description: String(descricao || "Câmara GSA - Auditoria Pericial"),
        payment_method_id: "pix",
        payer: { 
          email: payerEmail,
          first_name: firstName,
          last_name: lastName
        },
        external_reference: `${processoId}_${level || 1}`
      };

      // Só envia notification_url se for uma URL absoluta e válida para o MP (domínios públicos)
      if (notificationUrl && notificationUrl.startsWith("http") && notificationUrl.includes("://") && notificationUrl.length > 15) {
        mpPayload.notification_url = notificationUrl;
      }

      const mpResponse = await axios.post("https://api.mercadopago.com/v1/payments", mpPayload, {
        headers: mpHeaders,
        timeout: 15000 
      });

      console.log(`[MP] Status code: ${mpResponse.status}`);
      const mpData = mpResponse.data;

      if (!mpData || !mpData.point_of_interaction) {
        console.error("[MP] Resposta inesperada:", JSON.stringify(mpData));
        throw new Error("Resposta do Mercado Pago não possui dados de transação (PIX). Verifique se sua conta permite esse meio de pagamento.");
      }

      console.log(`[MP] Checkout concluído: ID ${mpData.id}`);
      return res.json({
        qr_code: mpData.point_of_interaction.transaction_data.qr_code,
        qr_code_base64: mpData.point_of_interaction.transaction_data.qr_code_base64,
        payment_id: mpData.id,
        payment_url: mpData.point_of_interaction.transaction_data.ticket_url,
        status: mpData.status,
        gateway: "mercadopago"
      });

    } catch (err: any) {
      console.error("Erro no checkout Pix:", err.response?.data || err.message);
      let detail = err.response?.data?.message || err.response?.data?.description || err.message;
      
      // Tratamento específico para erro de autenticação do MP
      if (activeGateway === "mercadopago" && (err.response?.status === 401 || detail.includes("access_token"))) {
        const isTooShort = mpToken && mpToken.length < 60;
        detail = "Erro de Autenticação: O Mercado Pago rejeitou seu Access Token. ";
        if (isTooShort) {
          detail += "DICA: O token informado parece ser muito curto (" + mpToken.length + " chars). Certifique-se de que você está usando o 'Access Token' (Começa com APP_USR- e é longo) e NÃO a 'Public Key'. ";
        }
        detail += "Por favor, gere um novo 'Access Token' de Produção no painel do Mercado Pago e atualize as Configurações.";
      }

      res.status(500).json({ 
        error: "Falha na comunicação com o Gateway", 
        detail: `Erro retornado pelo ${activeGateway.toUpperCase()}: ${detail}`
      });
    }
  });

  // Helper: Registrar Pagamento Aprovado
  async function registrarPagamentoAprovado(processoId: string, level: string, valor: number, gateway: string, externalId: string) {
    if (!db) return;

    try {
      // SEGURANÇA: Verificação de Idempotência (Evita processar a mesma transação duas vezes)
      const transacaoId = `TRX-${externalId}`; // Mudança para ID determinístico baseado no gateway
      
      const transacaoExistente = await db.collection("financeiro_transacoes").doc(transacaoId).get();
      if (transacaoExistente.exists) {
        console.log(`[PAYMENT] Transação ${externalId} já processada anteriormente. Ignorando.`);
        return;
      }

      // 1. Determinar o novo status funcional do processo
      // Level 1 (R$ 17): Resultando Liberado
      // Level 2 (R$ 47): Laudo Liberado
      // Level 3 (R$ 297): Mediação Iniciada
      let novoStatus = "PROCESSANDO"; 
      let tipoTaxa = "OUTROS";
      
      const processoDoc = await db.collection("processos").doc(processoId).get();
      const processoData = processoDoc.data() || {};
      const clienteId = processoData.cliente_id || null;
      let finalNup = processoData.nup;

      if (level === "1") {
        novoStatus = "SIMULACAO_PAGA";
        tipoTaxa = "DESBLOQUEIO_ANALISE";
      } else if (level === "2") {
        novoStatus = "LAUDO_PAGO";
        tipoTaxa = "LAUDO_TECNICO";
      } else if (level === "3") {
        novoStatus = "MEDIACAO_CONTRATADA";
        tipoTaxa = "TAP_MEDIACAO";
        if (!finalNup) {
           finalNup = await generateNUP();
        }
      } else if (level === "LIMPA_NOME") {
        novoStatus = "APPROVED"; // Compatível com polling do frontend
        tipoTaxa = "LIMPA_NOME_ATIVACAO";
      }

      // 2. Atualizar o Processo (Usando set com merge para garantir criação se necessário)
      await db.collection("processos").doc(processoId).set({
        status: novoStatus,
        nup: finalNup,
        ultima_atualizacao: new Date().toISOString(),
        data_pagamento_tap: level === "3" ? new Date().toISOString() : undefined,
        metodo_pagamento: gateway.startsWith("MANUAL") ? gateway : `AUTOMATICO_${gateway.toUpperCase()}`,
        logs: admin.firestore.FieldValue.arrayUnion({
          status: novoStatus,
          data: new Date().toISOString(),
          mensagem: gateway.startsWith("MANUAL") 
            ? `Pagamento de R$ ${valor} aprovado MANUALMENTE pelo Administrador. Transação registrada.`
            : `Pagamento de R$ ${valor} aprovado via ${gateway}. Status atualizado e transação registrada.`
        })
      }, { merge: true });

      // 3. Registrar a Transação Financeira
      await db.collection("financeiro_transacoes").doc(transacaoId).set({
        id: transacaoId,
        processo_id: processoId,
        cliente_id: clienteId,
        tipo_taxa: tipoTaxa,
        valor: Number(valor),
        status_pagamento: "PAGO", // Status solicitado pelo usuário
        gateway: gateway,
        external_id: externalId,
        data_pagamento: new Date().toISOString(),
        criado_em: admin.firestore.FieldValue.serverTimestamp()
      });

      // 4. Sincronizar com Consulta Pública (Sempre usando o processoId caso não tenha NUP)
      const consultaId = finalNup ? finalNup : processoId;
      
      // If we just generated NUP, we should update the original document in consulta_publica to reflect NUP
      // and maybe link it. Actually we created it with DocId = processoId. Let's just keep using processoId as DocId, but add NUP field
      await db.collection("consulta_publica").doc(processoId).set({
        nup: finalNup,
        processo_id: processoId,
        status: novoStatus,
        ultima_atualizacao: new Date().toISOString(),
        logs: admin.firestore.FieldValue.arrayUnion({
          status: novoStatus,
          data: new Date().toISOString(),
          mensagem: `Status atualizado para ${novoStatus} após processamento do pagamento via ${gateway}. ${finalNup && !processoData.nup ? `NUP ${finalNup} gerado.` : ''}`
        })
      }, { merge: true });

      console.log(`[PAYMENT_SUCCESS] Sincronização pública concluída para processo: ${processoId}`);
      console.log(`[PAYMENT] Sucesso: Processo ${processoId} (NUP: ${finalNup}) atualizado. Transação ${transacaoId} registrada.`);

      // 5. Enviar Notificação por E-mail (Automático)
      try {
        const emailCliente = processoData.cliente_email || processoData.email;
        if (emailCliente) {
          let subject = "Câmara GSA - Atualização do seu Protocolo";
          let htmlBody = `<h1>Olá, ${processoData.cliente_nome || 'Cliente'}!</h1>`;
          
          if (novoStatus === "SIMULACAO_PAGA") {
            subject = "GSA - Sua Análise foi Desbloqueada!";
            htmlBody += `<p>O seu pagamento de R$ ${valor} foi confirmado. Sua análise inicial está disponível para visualização no portal.</p>`;
          } else if (novoStatus === "LAUDO_PAGO") {
            subject = "GSA - Seu Laudo Pericial está Pronto!";
            htmlBody += `<p>O seu pagamento do laudo foi processado. O PDF completo está disponível no portal para download.</p>`;
          } else if (novoStatus === "MEDIACAO_CONTRATADA") {
            subject = "GSA - Protocolo de Mediação Iniciado!";
            htmlBody += `<p>Sua Taxa Administrativa (TAP) foi paga. Seu NUP é <strong>${finalNup}</strong>. Nossa equipe entrará em contato em breve.</p>`;
          } else if (novoStatus === "APPROVED") {
            subject = "GSA - Protocolo Ativado com Sucesso!";
            htmlBody += `<p>Seu pagamento foi confirmado e seu protocolo está ativo em nosso sistema.</p>`;
          }

          htmlBody += `<p>Para acompanhar o status em tempo real, acesse o Portal do Cliente com seu CPF.</p>`;
          htmlBody += `<br><p>Atenciosamente,<br>Equipe de Conciliação GSA</p>`;

          console.log(`[PAYMENT-EMAIL] Disparando notificação para: ${emailCliente}`);
          await enviarNotificacaoEmail(emailCliente, subject, htmlBody, processoId, "EMAIL_PAGAMENTO_CONFIRMADO");
        }
      } catch (emailErr: any) {
        console.error("[PAYMENT-EMAIL] Falha ao enviar notificação automática:", emailErr.message);
      }
    } catch (err) {
      console.error(`[PAYMENT] Erro ao registrar aprovação para ${processoId}:`, err);
    }
  }

  // Admin: Confirmação Manual de Pagamento (Segurança e Auditoria)
  app.post("/api/admin/confirmar-pagamento", async (req, res) => {
    const { processoId, level, valor, gateway } = req.body;

    if (!processoId || !level) {
      return res.status(400).json({ error: "processoId e level são obrigatórios." });
    }

    try {
      console.log(`[ADMIN] Iniciando aprovação manual para o processo ${processoId}`);
      
      // Chama a mesma lógica robusta dos webhooks para garantir consistência
      await registrarPagamentoAprovado(
        processoId, 
        String(level), 
        valor || 0, 
        gateway || "MANUAL_ADMIN", 
        `MANUAL-${Date.now()}`
      );

      res.json({ success: true, message: "Pagamento aprovado manualmente e registrado no financeiro." });
    } catch (err: any) {
      console.error("[ADMIN] Erro na aprovação manual:", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Verificação Ativa de Pagamento (Fallback se Webhook falhar)
  app.get("/api/payment-status/:gateway/:paymentId", async (req, res) => {
    const { gateway, paymentId } = req.params;
    const { processoId, level } = req.query;

    if (!paymentId || !gateway) {
      return res.status(400).json({ error: "Parâmetros ausentes." });
    }

    try {
      console.log(`[VERIFY] Iniciando verificação ativa: ID ${paymentId} Gateway ${gateway} Processo ${processoId}`);
      
      if (gateway === "asaas") {
        const asaasKey = process.env.ASAAS_API_KEY || "";
        const trimmedKey = asaasKey.trim();
        const asaasHeaders = { "access_token": trimmedKey };
        const isAsaasSandbox = trimmedKey.startsWith('$aach_');
        const asaasBaseUrl = isAsaasSandbox ? "https://sandbox.asaas.com/api/v3" : "https://www.asaas.com/api/v3";

        const response = await axios.get(`${asaasBaseUrl}/payments/${paymentId}`, { headers: asaasHeaders });
        const payment = response.data;

        // Status possíveis: RECEIVED, CONFIRMED, RECEIVED_IN_CASH, etc.
        const isApproved = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(payment.status);

        if (isApproved && processoId && level) {
          console.log(`[VERIFY] Pagamento ${paymentId} CONFIRMADO no Asaas. Sincronizando banco...`);
          await registrarPagamentoAprovado(
            String(processoId), 
            String(level), 
            payment.value, 
            "ASAAS_VERIFY", 
            paymentId
          );
        }

        return res.json({ 
          status: payment.status, 
          isApproved,
          value: payment.value,
          gateway: "asaas"
        });
      }

      if (gateway === "mercadopago") {
        let mpToken = (process.env.MP_ACCESS_TOKEN || "").trim();
        if (db) {
          try {
            const configDoc = await db.collection("config").doc("tracking").get();
            if (configDoc.exists && configDoc.data()?.mercadoPagoKey) {
              mpToken = configDoc.data()?.mercadoPagoKey.trim();
            }
          } catch (e) {
            console.error("Erro config mp:", e);
          }
        }
        
        const response = await axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
          headers: { "Authorization": `Bearer ${mpToken}` }
        });
        
        const payment = response.data;
        const isApproved = payment.status === "approved";

        if (isApproved && processoId && level) {
          console.log(`[VERIFY] Pagamento ${paymentId} CONFIRMADO no Mercado Pago. Sincronizando banco...`);
          await registrarPagamentoAprovado(
            String(processoId), 
            String(level), 
            payment.transaction_amount, 
            "MP_VERIFY", 
            String(paymentId)
          );
        }

        return res.json({ 
          status: payment.status, 
          isApproved,
          value: payment.transaction_amount,
          gateway: "mercadopago"
        });
      }

      res.status(400).json({ error: "Gateway não suportado para verificação ativa." });

    } catch (err: any) {
      console.error("[VERIFY] Erro na verificação ativa:", err.response?.data || err.message);
      res.status(500).json({ error: "Erro ao consultar gateway.", details: err.message });
    }
  });

  // --- SERVIÇO DE NOTIFICAÇÃO (WHATSAPP MOCK) ---
  const sendWhatsAppNotification = async (to: string, message: string) => {
    console.log(`[WHATSAPP_SIMULATOR] Enviando para ${to}: "${message}"`);
    // Aqui você integraria com Evolution API, Z-API ou Twilio
    return { success: true, messageId: `msg_${Date.now()}` };
  };

  // Webhook Asaas
  const asaasWebhook = async (req: any, res: any) => {
    try {
      // Robust detection: Asaas might wrap in {event, payment} or send raw payment
      let event = req.body.event;
      let payment = req.body.payment;
      
      if (!event && req.body.externalReference) {
        // Guessing raw payment object sent
        event = "PAYMENT_CONFIRMED"; // Default guess for manual test/raw
        payment = req.body;
      }

      const webhookTokenReceived = req.headers["asaas-access-token"];
      
      console.log(`[WEBHOOK_ASAAS] Event: ${event} | Payment ID: ${payment?.id} | ExtRef: ${payment?.externalReference}`);

      // SEGURANÇA: Validação de Token de Webhook (Evita Spoofing)
      const expectedToken = process.env.ASAAS_WEBHOOK_TOKEN;
      if (expectedToken && webhookTokenReceived !== expectedToken) {
        console.error("[SECURITY] Webhook Asaas com token inválido detectado!");
        return res.status(401).send("UNAUTHORIZED"); 
      }

      // Respondemos rápido para evitar timeouts do Asaas
      res.status(200).send("OK");

      const paymentConfirmedEvents = ["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED_IN_CASH"];
      
      if (paymentConfirmedEvents.includes(event)) {
        const externalReference = payment.externalReference;
        if (externalReference && db) {
          console.log(`[WEBHOOK_ASAAS] Processing reference: ${externalReference}`);
          
          if (externalReference.includes("_")) {
            // Fluxo de Processo (Client Portal / Financeiro) - Formato ID_LEVEL
            const parts = externalReference.split("_");
            const processoId = parts[0];
            const level = parts[1];
            await registrarPagamentoAprovado(processoId, level, payment.value, "ASAAS", payment.id);
          } else if (externalReference.startsWith("LN-")) {
            // Fluxo Limpa Nome Processos
            const processRef = db.collection("processos").doc(externalReference);
            const processDoc = await processRef.get();
            if (processDoc.exists) {
              const pData = processDoc.data();
              await processRef.update({
                status: "APPROVED",
                paidAt: new Date().toISOString(),
                paymentGatewayId: payment.id,
                paymentStatus: "CONFIRMED"
              });
              console.log(`[WEBHOOK_ASAAS] Processo Limpa Nome ${externalReference} aprovado.`);

              if (pData?.whatsapp) {
                await sendWhatsAppNotification(
                  pData.whatsapp,
                  `Olá ${pData.nome || 'Cliente'}, seu protocolo ${externalReference} foi ativado com sucesso! Nossa consultora Eloisa já recebeu seu caso e entrará em contato em breve para o cronograma de suspensão das cobranças.`
                );
              }
            } else {
              console.warn(`[WEBHOOK_ASAAS] Processo ${externalReference} não encontrado.`);
            }
          } else {
            // Fluxo de Lead (App Online / Análise Online) ou outros sem prefixo
            const leadRef = db.collection("leads").doc(externalReference);
            const leadDoc = await leadRef.get();

            if (leadDoc.exists) {
              const leadData = leadDoc.data();
              await leadRef.update({
                paymentStatus: "PAGO",
                status: "EM_ANALISE",
                paymentId: payment.id,
                paidValue: payment.value,
                paidAt: new Date().toISOString(),
                logs: admin.firestore.FieldValue.arrayUnion({
                  status: "EM_ANALISE",
                  data: new Date().toISOString(),
                  mensagem: "Pagamento recebido via Asaas. Caso movido para análise técnica."
                })
              });
              
              console.log(`[WEBHOOK_ASAAS] Lead ${externalReference} atualizado para EM_ANALISE.`);
              
              if (leadData?.whatsapp) {
                await sendWhatsAppNotification(
                  leadData.whatsapp, 
                  `Olá ${leadData.nome || 'Cliente'}, recebemos seu pagamento! Sua solicitação entrou em nossa fila de análise técnica prioritária. Em breve entraremos em contato para os próximos passos.`
                );
              }
            } else {
              // Try as a process just in case prefix was missing
              const procRef = db.collection("processos").doc(externalReference);
              const procDoc = await procRef.get();
              if (procDoc.exists) {
                await registrarPagamentoAprovado(externalReference, "1", payment.value, "ASAAS_AUTO", payment.id);
              } else {
                console.warn(`[WEBHOOK_ASAAS] Nenhuma referência encontrada para ${externalReference}`);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error("[WEBHOOK_ASAAS] Erro crítico no processamento:", err);
    }
  };

  app.post("/api/webhook", asaasWebhook);
  app.post("/api/webhook/asaas", asaasWebhook);
  app.post("/api/webhooks/asaas", asaasWebhook);

  // Webhook Mercado Pago
  const mpWebhook = async (req: any, res: any) => {
    try {
      const { action, type, data } = req.body;
      const paymentId = data?.id || req.query.id;
      
      console.log(`[WEBHOOK_MP] Recebido: Action=${action}, Type=${type}, ID=${paymentId}`);

      // Respondemos rápido para evitar timeouts
      res.status(200).send("OK");

      const relevantTypes = ["payment", "payment.updated", "payment.created"];
      if (relevantTypes.includes(type) || relevantTypes.includes(action)) {
        if (!paymentId) return;

        let mpToken = process.env.MP_ACCESS_TOKEN || "";
        if (db) {
          const configDoc = await db.collection("config").doc("tracking").get();
          if (configDoc.exists) {
            const configData = configDoc.data();
            mpToken = configData?.mercadoPagoKey || configData?.mp_access_token || mpToken;
          }
        }

        if (!mpToken || mpToken.length < 10) {
          console.error("[WEBHOOK_MP] Erro: Token do Mercado Pago não configurado.");
          return;
        }

        const mpResponse = await axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
          headers: { "Authorization": `Bearer ${mpToken.trim()}` }
        });

        const payment = mpResponse.data;
        if (payment.status === "approved") {
          const externalReference = payment.external_reference;
          console.log(`[WEBHOOK_MP] Pagamento ${paymentId} APROVADO. Ref: ${externalReference}`);
          
          if (externalReference && db) {
            if (externalReference.startsWith("LN-")) {
              const processRef = db.collection("processos").doc(externalReference);
              const processDoc = await processRef.get();
              if (processDoc.exists) {
                const pData = processDoc.data();
                await processRef.update({
                  status: "APPROVED",
                  paidAt: new Date().toISOString(),
                  paymentGatewayId: String(payment.id),
                  paymentStatus: "CONFIRMED"
                });
                console.log(`[WEBHOOK_MP] Processo Limpa Nome ${externalReference} aprovado.`);

                if (pData?.whatsapp) {
                  await sendWhatsAppNotification(
                    pData.whatsapp,
                    `Olá ${pData.nome || 'Cliente'}, seu protocolo ${externalReference} foi ativado com sucesso! Nossa consultora Eloisa já recebeu seu caso e entrará em contato em breve para o cronograma de suspensão das cobranças.`
                  );
                }
              }
            } else if (externalReference.includes("_")) {
              const [processoId, level] = externalReference.split("_");
              await registrarPagamentoAprovado(processoId, level, payment.transaction_amount, "MERCADOPAGO", String(payment.id));
            } else {
              // Try lead flow or direct process
              const leadRef = db.collection("leads").doc(externalReference);
              const leadDoc = await leadRef.get();
              if (leadDoc.exists) {
                await leadRef.update({
                  paymentStatus: "PAGO",
                  status: "EM_ANALISE",
                  paymentId: String(payment.id),
                  paidValue: payment.transaction_amount,
                  paidAt: new Date().toISOString()
                });
              } else {
                const procRef = db.collection("processos").doc(externalReference);
                const procDoc = await procRef.get();
                if (procDoc.exists) {
                  await registrarPagamentoAprovado(externalReference, "1", payment.transaction_amount, "MP_AUTO", String(payment.id));
                }
              }
            }
          }
        } else {
          console.log(`[WEBHOOK_MP] Pagamento ${paymentId} ignorado. Status: ${payment.status}`);
        }
      }
    } catch (error: any) {
      console.error("[WEBHOOK_MP] Erro ao processar:", error.response?.data || error.message);
    }
  };

  app.post("/api/webhook/mercadopago", mpWebhook);
  app.post("/api/webhooks/mercadopago", mpWebhook);

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    console.log(`[SERVER] Serving static files from: ${distPath}`);
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Always listen on the configured port for Cloud Run, but NOT on Vercel
  if (!process.env.VERCEL) {
    const server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });

    server.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        console.error(`Porta ${PORT} ja esta em uso.`);
        process.exit(1);
      }
      console.error("Falha ao iniciar servidor:", error);
      process.exit(1);
    });
  }
}

await startServer().catch(err => {
  console.error("🛑 CRITICAL: Failed to start server:", err);
  process.exit(1);
});

export default app;