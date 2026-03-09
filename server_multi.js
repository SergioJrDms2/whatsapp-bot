const express = require('express');
const { 
    default: makeWASocket, 
    DisconnectReason, 
    useMultiFileAuthState,
    downloadContentFromMessage,
    fetchLatestBaileysVersion  
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');

const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });

const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const app = express();
app.use(express.json());

// Webhook URL do N8N
const webhookUrl = 'http://localhost:5678/webhook/whatsapp-starbank70';

// ==========================================
// GERENCIADOR DE INSTÂNCIAS
// Cada instância tem seu próprio sock, sessão e controle
// ==========================================
const instances = new Map();
// Estrutura: { sock, isConnected, qrCodeData, userSessions: Map }

const SESSION_TIMEOUT = 30 * 60 * 1000; // 30 minutos

const FILTER_CONFIG = {
    acceptPrivateChats: true,
    acceptGroups: false,
    acceptChannels: false
};

function getInstance(instanceId) {
    if (!instances.has(instanceId)) {
        instances.set(instanceId, {
            sock: null,
            isConnected: false,
            qrCodeData: null,
            userSessions: new Map()
        });
    }
    return instances.get(instanceId);
}

function getSession(instanceId, phoneNumber) {
    const instance = getInstance(instanceId);
    if (!instance.userSessions.has(phoneNumber)) {
        instance.userSessions.set(phoneNumber, {
            firstMessageSent: false,
            lastInteraction: Date.now(),
            messagesCount: 0
        });
    }
    return instance.userSessions.get(phoneNumber);
}

function updateSession(instanceId, phoneNumber, updates) {
    const session = getSession(instanceId, phoneNumber);
    Object.assign(session, updates, { lastInteraction: Date.now() });
}

// Limpar sessões antigas
setInterval(() => {
    const now = Date.now();
    for (const [instanceId, instance] of instances.entries()) {
        for (const [phone, session] of instance.userSessions.entries()) {
            if (now - session.lastInteraction > SESSION_TIMEOUT) {
                instance.userSessions.delete(phone);
                console.log(`🗑️ [${instanceId}] Sessão expirada: ${phone}`);
            }
        }
    }
}, 5 * 60 * 1000);

// ==========================================
// CONECTAR UMA INSTÂNCIA
// Mesma lógica do servidor original que funcionava
// ==========================================
async function connectInstance(instanceId) {
    const instance = getInstance(instanceId);

    if (instance.sock) {
        console.log(`⚠️ [${instanceId}] Socket já ativo, ignorando nova chamada`);
        return;
    }

    console.log(`📱 [${instanceId}] Iniciando conexão...`);

    // Cada instância usa sua própria pasta de autenticação
    const { state, saveCreds } = await useMultiFileAuthState(`auth_info_${instanceId}`);

    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`📱 [${instanceId}] WhatsApp Web v${version.join('.')} | Última versão: ${isLatest}`);

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false  // já deprecated, melhor deixar false
    });

    instance.sock = sock;

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            instance.qrCodeData = qr;
            console.log(`\n✅ [${instanceId}] QR PRONTO! Acesse: http://localhost:8080/instance/${instanceId}/qrcode/html\n`);
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            instance.isConnected = false;
            instance.qrCodeData = null;
            instance.sock = null;

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`❌ [${instanceId}] Conexão fechada (código: ${statusCode}). Reconectando: ${shouldReconnect}`);

            if (shouldReconnect) {
                setTimeout(() => connectInstance(instanceId), 3000);
            } else {
                console.log(`⚠️ [${instanceId}] Sessão encerrada. Delete "auth_info_${instanceId}" para novo QR.`);
                instances.delete(instanceId);
            }
            } else if (connection === 'open') {
                instance.isConnected = true;
                // Extrai o número do formato "5511956366599:12@s.whatsapp.net"
                const phoneNumber = sock.user?.id?.split(':')[0]?.split('@')[0] || instanceId;
                instance.phoneNumber = phoneNumber;
                console.log(`✅ [${instanceId}] WhatsApp conectado! Número real: ${phoneNumber}`);
            }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const from = msg.key.remoteJid;
            const isFromAdmin = msg.key.fromMe === true;

            const isPrivateChat = from.endsWith('@s.whatsapp.net');
            const isGroup = from.endsWith('@g.us');
            const isChannel = from.endsWith('@newsletter');

            if (!isFromAdmin) {
                if (isPrivateChat && !FILTER_CONFIG.acceptPrivateChats) {
                    console.log(`⏭️ [${instanceId}] Ignorado (PRIVADO): ${from}`);
                    continue;
                }
                if (isGroup && !FILTER_CONFIG.acceptGroups) {
                    console.log(`⏭️ [${instanceId}] Ignorado (GRUPO): ${from}`);
                    continue;
                }
                if (isChannel && !FILTER_CONFIG.acceptChannels) {
                    console.log(`⏭️ [${instanceId}] Ignorado (CANAL): ${from}`);
                    continue;
                }
            }

            const chatType = isPrivateChat ? 'private' : isGroup ? 'group' : 'channel';
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
            const messageType = Object.keys(msg.message)[0];

            const session = getSession(instanceId, from);
            if (!isFromAdmin) session.messagesCount++;

            const isFirstMessage = session.messagesCount === 1;
            const botJaAtendeu = session.firstMessageSent;

            if (isFromAdmin) {
                console.log(`👤 [${instanceId}] ADMIN → ${from}: ${text}`);
            } else {
                console.log(`📩 [${instanceId}] #${session.messagesCount} (${chatType.toUpperCase()}) de ${from}: ${text}`);
                console.log(`   └─ Primeira mensagem? ${isFirstMessage ? 'SIM' : 'NÃO'}`);
                console.log(`   └─ Bot já atendeu? ${botJaAtendeu ? 'SIM' : 'NÃO'}`);
            }

            try {
                const response = await fetch(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        instanceId: instance.phoneNumber || instanceId,        
                        from,
                        text,
                        messageType,
                        timestamp: msg.messageTimestamp,
                        pushName: msg.pushName,
                        chatType,
                        isFirstMessage,
                        isNewConversation: isFirstMessage,
                        sessionInfo: {
                            messagesCount: session.messagesCount,
                            firstMessageSent: session.firstMessageSent
                        },
                        message: msg
                    })
                });

                if (response.ok) {
                    console.log(`✅ [${instanceId}] Enviado para N8N`);
                    if (!isFromAdmin && !session.firstMessageSent) {
                        updateSession(instanceId, from, { firstMessageSent: true });
                        console.log(`   └─ ✅ Bot iniciou atendimento`);
                    }
                } else {
                    console.error(`❌ [${instanceId}] Erro N8N: ${response.status}`);
                }
            } catch (err) {
                console.error(`❌ [${instanceId}] Erro webhook:`, err.message);
            }
        }
    });
}

// ==========================================
// API: GERENCIAMENTO DE INSTÂNCIAS
// ==========================================

// Iniciar instância
app.post('/instance/:id/start', async (req, res) => {
    const instanceId = req.params.id;
    try {
        await connectInstance(instanceId);
        res.json({ success: true, instanceId, message: 'Instância iniciada. Aguarde o QR se necessário.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Status de uma instância
app.get('/instance/:id/status', (req, res) => {
    const instanceId = req.params.id;
    const instance = instances.get(instanceId);
    if (!instance) return res.status(404).json({ error: 'Instância não encontrada' });
    res.json({
        instanceId,
        connected: instance.isConnected,
        hasQR: instance.qrCodeData !== null,
        activeSessions: instance.userSessions.size
    });
});

// QR Code em JSON
app.get('/instance/:id/qrcode', (req, res) => {
    const instanceId = req.params.id;
    const instance = instances.get(instanceId);
    if (!instance?.qrCodeData) return res.status(404).json({ error: 'QR não disponível ainda. Aguarde.' });
    res.json({ instanceId, qr: instance.qrCodeData });
});

// QR Code em HTML (abrir no navegador e escanear)
app.get('/instance/:id/qrcode/html', (req, res) => {
    const instanceId = req.params.id;
    const instance = instances.get(instanceId);
    if (!instance?.qrCodeData) {
        return res.send(`
            <html><body style="background:#111;color:white;font-family:sans-serif;text-align:center;padding:50px">
            <h2>⏳ QR ainda não disponível para [${instanceId}]</h2>
            <p>Aguarde e recarregue a página (F5)</p>
            <script>setTimeout(()=>location.reload(), 3000)</script>
            </body></html>
        `);
    }
    res.send(`
        <html><body style="background:#111;color:white;font-family:sans-serif;text-align:center;padding:50px">
        <h2>📱 Escaneie com o WhatsApp [${instanceId}]</h2>
        <img src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(instance.qrCodeData)}" 
             style="border:8px solid white;border-radius:8px"/>
        <p>QR expira em ~20s. Se expirar, recarregue (F5)</p>
        <script>setTimeout(()=>location.reload(), 15000)</script>
        </body></html>
    `);
});

// Parar instância
app.post('/instance/:id/stop', async (req, res) => {
    const instanceId = req.params.id;
    const instance = instances.get(instanceId);
    if (!instance?.sock) return res.status(404).json({ error: 'Instância não encontrada' });
    try {
        await instance.sock.logout();
        instances.delete(instanceId);
        res.json({ success: true, message: `Instância ${instanceId} encerrada` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Listar todas as instâncias
app.get('/instances', (req, res) => {
    const list = [];
    for (const [id, instance] of instances.entries()) {
        list.push({
            instanceId: id,
            connected: instance.isConnected,
            hasQR: instance.qrCodeData !== null,
            activeSessions: instance.userSessions.size
        });
    }
    res.json({ total: list.length, instances: list });
});

// ==========================================
// API: ENVIAR MENSAGENS
// ==========================================

app.post('/send', async (req, res) => {
    const { phone, message, instanceId = 'numero1' } = req.body;

    // Tenta encontrar por instanceId direto, ou pelo phoneNumber
    let instance = instances.get(instanceId);
    if (!instance) {
        // Procura por número de telefone caso instanceId seja o número
        for (const [id, inst] of instances.entries()) {
            if (inst.phoneNumber === instanceId) {
                instance = inst;
                break;
            }
        }
    }

    if (!instance?.isConnected) {
        return res.status(400).json({ error: `Instância "${instanceId}" não conectada` });
    }
    if (!phone || !message) {
        return res.status(400).json({ error: 'Parâmetros "phone" e "message" obrigatórios' });
    }

    try {
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        await instance.sock.sendMessage(jid, { text: message });
        console.log(`✅ [${instanceId}] Mensagem enviada para ${phone}`);
        res.json({ success: true, message: 'Mensagem enviada com sucesso' });
    } catch (err) {
        console.error(`❌ [${instanceId}] Erro ao enviar:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/send-audio', upload.single('audio'), async (req, res) => {
    const { phone, message, instanceId = 'numero2' } = req.body;

    // Tenta encontrar por instanceId direto, ou pelo phoneNumber
    let instance = instances.get(instanceId);
    if (!instance) {
        // Procura por número de telefone caso instanceId seja o número
        for (const [id, inst] of instances.entries()) {
            if (inst.phoneNumber === instanceId) {
                instance = inst;
                break;
            }
        }
    }

    if (!instance?.isConnected) {
        return res.status(400).json({ error: `Instância "${instanceId}" não conectada` });
    }
    if (!phone || !audioBuffer) {
        return res.status(400).json({ error: 'Parâmetros "phone" e "audio" obrigatórios' });
    }

    try {
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        await instance.sock.sendMessage(jid, {
            audio: audioBuffer,
            mimetype: 'audio/mp4',
            ptt: false
        });
        console.log(`✅ [${instanceId}] Áudio enviado para ${phone}`);
        res.json({ success: true, message: 'Áudio enviado com sucesso' });
    } catch (err) {
        console.error(`❌ [${instanceId}] Erro ao enviar áudio:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// API: DOWNLOAD DE MÍDIA
// ==========================================

app.post('/download-media', async (req, res) => {
    const { message } = req.body;

    if (!message?.message) {
        return res.status(400).json({ error: 'Objeto "message" é obrigatório' });
    }

    try {
        const messageContent = message.message;
        const mediaTypes = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

        let mediaType = null;
        let mediaMessage = null;

        for (const type of mediaTypes) {
            if (messageContent[type]) {
                mediaType = type;
                mediaMessage = messageContent[type];
                break;
            }
        }

        if (!mediaType) return res.status(400).json({ error: 'Mensagem não contém mídia válida' });

        console.log(`📥 Baixando: ${mediaMessage.fileName || 'mídia'} (${mediaType})`);

        const stream = await downloadContentFromMessage(
            mediaMessage,
            mediaType.replace('Message', '')
        );

        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);

        console.log(`✅ Arquivo descriptografado: ${buffer.length} bytes`);

        const contentType = mediaMessage.mimetype || 'application/octet-stream';
        const fileName = mediaMessage.fileName || `media.${contentType.split('/')[1]}`;

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.setHeader('Content-Length', buffer.length);
        res.send(buffer);

    } catch (err) {
        console.error('❌ Erro ao baixar mídia:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// API: TTS
// ==========================================

app.post('/tts', async (req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'Parâmetro "text" obrigatório' });

    try {
        const tts = new MsEdgeTTS();
        await tts.setMetadata('pt-BR-FranciscaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const { audioStream } = await tts.toStream(text);

        const chunks = [];
        audioStream.on('data', chunk => chunks.push(chunk));
        audioStream.on('end', () => {
            const buffer = Buffer.concat(chunks);
            res.setHeader('Content-Type', 'audio/mp3');
            res.setHeader('Content-Length', buffer.length);
            res.send(buffer);
            console.log(`✅ TTS gerado: ${buffer.length} bytes`);
        });
        audioStream.on('error', err => res.status(500).json({ error: err.message }));
    } catch (err) {
        console.error('❌ Erro TTS:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// API: SESSÕES E FILTROS (compatibilidade)
// ==========================================

app.get('/status', (req, res) => {
    const list = [];
    for (const [id, instance] of instances.entries()) {
        list.push({ instanceId: id, connected: instance.isConnected });
    }
    res.json({ instances: list, total: list.length, filters: FILTER_CONFIG });
});

app.get('/sessions', (req, res) => {
    const result = {};
    for (const [instanceId, instance] of instances.entries()) {
        result[instanceId] = [];
        for (const [phone, data] of instance.userSessions.entries()) {
            result[instanceId].push({
                phone,
                ...data,
                lastInteractionFormatted: new Date(data.lastInteraction).toLocaleString('pt-BR')
            });
        }
    }
    res.json(result);
});

app.post('/reset-session', (req, res) => {
    const { phone, instanceId = 'numero1' } = req.body;
    if (!phone) return res.status(400).json({ error: 'Parâmetro "phone" obrigatório' });
    const instance = instances.get(instanceId);
    if (instance?.userSessions.has(phone)) {
        instance.userSessions.delete(phone);
        console.log(`🔄 [${instanceId}] Sessão resetada: ${phone}`);
    }
    res.json({ success: true });
});

app.post('/reset-all-sessions', (req, res) => {
    const { instanceId } = req.body;
    if (instanceId) {
        const instance = instances.get(instanceId);
        const count = instance?.userSessions.size || 0;
        instance?.userSessions.clear();
        res.json({ success: true, message: `${count} sessões resetadas em ${instanceId}` });
    } else {
        let total = 0;
        for (const instance of instances.values()) {
            total += instance.userSessions.size;
            instance.userSessions.clear();
        }
        res.json({ success: true, message: `${total} sessões resetadas em todas as instâncias` });
    }
});

app.get('/filters', (req, res) => res.json({ filters: FILTER_CONFIG }));
app.post('/filters', (req, res) => {
    const { acceptPrivateChats, acceptGroups, acceptChannels } = req.body;
    if (acceptPrivateChats !== undefined) FILTER_CONFIG.acceptPrivateChats = acceptPrivateChats;
    if (acceptGroups !== undefined) FILTER_CONFIG.acceptGroups = acceptGroups;
    if (acceptChannels !== undefined) FILTER_CONFIG.acceptChannels = acceptChannels;
    console.log('🔧 Filtros atualizados:', FILTER_CONFIG);
    res.json({ success: true, filters: FILTER_CONFIG });
});

app.get('/', (req, res) => {
    res.json({ status: 'running', instances: instances.size, webhook: webhookUrl });
});

// ==========================================
// INICIALIZAÇÃO
// ==========================================
const PORT = process.env.PORT || 8080;
app.listen(PORT, async () => {
    console.log(`\n🚀 ========================================`);
    console.log(`   Servidor Multi-Instância WhatsApp`);
    console.log(`   URL: http://localhost:${PORT}`);
    console.log(`   Webhook N8N: ${webhookUrl}`);
    console.log(`========================================`);
    console.log(`📋 Para conectar um número:`);
    console.log(`   POST http://localhost:${PORT}/instance/numero1/start`);
    console.log(`   POST http://localhost:${PORT}/instance/numero2/start`);
    console.log(`========================================`);
    console.log(`🌐 Para ver o QR no navegador:`);
    console.log(`   http://localhost:${PORT}/instance/numero1/qrcode/html`);
    console.log(`========================================\n`);

    // Auto-iniciar numero1 usando a sessão existente em auth_info_numero1
    // (renomeie sua pasta auth_info para auth_info_numero1)
    console.log('🔄 Auto-iniciando numero1...');
    await connectInstance('numero1');
});
