const express = require('express');
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');

const app = express();
app.use(express.json());

let sock = null;
let qrCodeData = null;
let isConnected = false;

// Webhook URL do N8N
let webhookUrl = 'http://localhost:5678/webhook/whatsapp-starbank3';

// ==========================================
// CONTROLE DE SESSÕES (evita mensagens repetidas)
// ==========================================
const userSessions = new Map(); // Armazena estado de cada usuário
const SESSION_TIMEOUT = 30 * 60 * 1000; // 30 minutos

function getSession(phoneNumber) {
    if (!userSessions.has(phoneNumber)) {
        userSessions.set(phoneNumber, {
            firstMessageSent: false,
            lastInteraction: Date.now(),
            messagesCount: 0
        });
    }
    return userSessions.get(phoneNumber);
}

function updateSession(phoneNumber, updates) {
    const session = getSession(phoneNumber);
    Object.assign(session, updates, { lastInteraction: Date.now() });
}

// Limpar sessões antigas a cada 5 minutos
setInterval(() => {
    const now = Date.now();
    for (const [phone, session] of userSessions.entries()) {
        if (now - session.lastInteraction > SESSION_TIMEOUT) {
            userSessions.delete(phone);
            console.log(`🗑️ Sessão expirada: ${phone}`);
        }
    }
}, 5 * 60 * 1000);

// ==========================================
// CONFIGURAÇÕES DE FILTRO
// ==========================================
const FILTER_CONFIG = {
    acceptPrivateChats: true,
    acceptGroups: false,
    acceptChannels: false
};

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    
    sock = makeWASocket({
        auth: state,
        printQRInTerminal: true
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        
        if (qr) {
            qrCodeData = qr;
            console.log('📱 QR Code gerado! Escaneie com seu WhatsApp:');
            qrcode.generate(qr, { small: true });
        }
        
        if (connection === 'close') {
            isConnected = false;
            qrCodeData = null;
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('❌ Conexão fechada. Reconectando:', shouldReconnect);
            if (shouldReconnect) {
                setTimeout(() => {
                    console.log('🔄 Tentando reconectar...');
                    connectToWhatsApp();
                }, 3000);
            } else {
                console.log('⚠️ Sessão encerrada. Delete a pasta "auth_info" e reinicie para novo QR Code.');
            }
        } else if (connection === 'open') {
            isConnected = true;
            console.log('✅ WhatsApp conectado com sucesso!');
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // Receber mensagens e enviar para N8N
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type === 'notify') {
            for (const msg of messages) {
                if (!msg.key.fromMe && msg.message) {
                    const from = msg.key.remoteJid;
                    
                    // FILTRO: Verificar tipo de chat
                    const isPrivateChat = from.endsWith('@s.whatsapp.net');
                    const isGroup = from.endsWith('@g.us');
                    const isChannel = from.endsWith('@newsletter');
                    
                    // Aplicar filtros de configuração
                    if (isPrivateChat && !FILTER_CONFIG.acceptPrivateChats) {
                        console.log(`⏭️ Mensagem ignorada (CONVERSA PRIVADA): ${from}`);
                        continue;
                    }
                    
                    if (isGroup && !FILTER_CONFIG.acceptGroups) {
                        console.log(`⏭️ Mensagem ignorada (GRUPO): ${from}`);
                        continue;
                    }
                    
                    if (isChannel && !FILTER_CONFIG.acceptChannels) {
                        console.log(`⏭️ Mensagem ignorada (CANAL): ${from}`);
                        continue;
                    }
                    
                    const chatType = isPrivateChat ? 'private' : isGroup ? 'group' : 'channel';
                    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
                    const messageType = Object.keys(msg.message)[0];
                    
                    // ==========================================
                    // CONTROLE DE SESSÃO - LÓGICA CORRIGIDA
                    // ==========================================
                    const session = getSession(from);
                    
                    // Incrementar contador de mensagens
                    session.messagesCount++;
                    
                    // Determinar se é primeira mensagem (NUNCA conversou antes)
                    const isFirstMessage = session.messagesCount === 1;
                    
                    // Determinar se bot já iniciou atendimento nesta sessão
                    const botJaAtendeu = session.firstMessageSent;
                    
                    console.log(`📩 Mensagem #${session.messagesCount} (${chatType.toUpperCase()}) de ${from}: ${text}`);
                    console.log(`   └─ É primeira mensagem EVER? ${isFirstMessage ? 'SIM' : 'NÃO'}`);
                    console.log(`   └─ Bot já atendeu nesta sessão? ${botJaAtendeu ? 'SIM' : 'NÃO'}`);
                    
                    // Enviar para webhook N8N com informações de sessão
                    if (webhookUrl) {
                        try {
                            const response = await fetch(webhookUrl, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ 
                                    from, 
                                    text, 
                                    messageType,
                                    timestamp: msg.messageTimestamp,
                                    pushName: msg.pushName,
                                    chatType: chatType,
                                    isFirstMessage: isFirstMessage,
                                    isNewConversation: isFirstMessage,
                                    sessionInfo: {
                                        messagesCount: session.messagesCount,
                                        firstMessageSent: session.firstMessageSent
                                    },
                                    message: msg 
                                })
                            });
                            
                            if (response.ok) {
                                console.log(`✅ Mensagem enviada para N8N`);
                                
                                // Marcar que o bot respondeu (só na primeira vez que responde)
                                if (!session.firstMessageSent) {
                                    updateSession(from, { firstMessageSent: true });
                                    console.log(`   └─ ✅ Marcado: Bot iniciou atendimento deste contato`);
                                }
                            } else {
                                console.error(`❌ Erro ao enviar para N8N: ${response.status}`);
                            }
                        } catch (err) {
                            console.error('❌ Erro ao enviar webhook:', err.message);
                        }
                    } else {
                        console.warn('⚠️ Webhook URL não configurada!');
                    }
                }
            }
        }
    });
}

// ==========================================
// API ENDPOINTS
// ==========================================

app.get('/status', (req, res) => {
    res.json({ 
        connected: isConnected,
        hasQR: qrCodeData !== null,
        webhookConfigured: webhookUrl !== '',
        filters: FILTER_CONFIG,
        activeSessions: userSessions.size
    });
});

app.get('/qrcode', (req, res) => {
    if (qrCodeData) {
        res.json({ qr: qrCodeData });
    } else {
        res.status(404).json({ error: 'QR Code não disponível' });
    }
});

app.post('/send', async (req, res) => {
    const { phone, message } = req.body;
    
    if (!isConnected) {
        return res.status(400).json({ error: 'WhatsApp não conectado' });
    }
    
    if (!phone || !message) {
        return res.status(400).json({ error: 'Parâmetros "phone" e "message" são obrigatórios' });
    }
    
    try {
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: message });
        console.log(`✅ Mensagem enviada para ${phone}`);
        res.json({ success: true, message: 'Mensagem enviada com sucesso' });
    } catch (err) {
        console.error(`❌ Erro ao enviar mensagem: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

// Endpoint para resetar sessão de um usuário
app.post('/reset-session', (req, res) => {
    const { phone } = req.body;
    
    if (!phone) {
        return res.status(400).json({ error: 'Parâmetro "phone" é obrigatório' });
    }
    
    if (userSessions.has(phone)) {
        userSessions.delete(phone);
        console.log(`🔄 Sessão resetada: ${phone}`);
        res.json({ success: true, message: 'Sessão resetada com sucesso' });
    } else {
        res.json({ success: true, message: 'Nenhuma sessão ativa para este número' });
    }
});

// Resetar TODAS as sessões
app.post('/reset-all-sessions', (req, res) => {
    const count = userSessions.size;
    userSessions.clear();
    console.log(`🔄 Todas as sessões resetadas (${count} sessões)`);
    res.json({ success: true, message: `${count} sessões resetadas` });
});

// Ver todas as sessões ativas
app.get('/sessions', (req, res) => {
    const sessions = [];
    for (const [phone, data] of userSessions.entries()) {
        sessions.push({
            phone,
            ...data,
            lastInteractionFormatted: new Date(data.lastInteraction).toLocaleString('pt-BR')
        });
    }
    res.json({ 
        total: sessions.length,
        sessions 
    });
});

app.post('/webhook', (req, res) => {
    const { url } = req.body;
    
    if (!url) {
        return res.status(400).json({ error: 'URL é obrigatória' });
    }
    
    webhookUrl = url;
    console.log(`🔗 Webhook configurado: ${webhookUrl}`);
    res.json({ success: true, webhook: webhookUrl });
});

app.get('/webhook', (req, res) => {
    res.json({ webhook: webhookUrl });
});

app.get('/filters', (req, res) => {
    res.json({ 
        filters: FILTER_CONFIG,
        description: {
            acceptPrivateChats: 'Aceita conversas 1-para-1',
            acceptGroups: 'Aceita mensagens de grupos',
            acceptChannels: 'Aceita mensagens de canais/newsletter'
        }
    });
});

app.post('/filters', (req, res) => {
    const { acceptPrivateChats, acceptGroups, acceptChannels } = req.body;
    
    if (acceptPrivateChats !== undefined) FILTER_CONFIG.acceptPrivateChats = acceptPrivateChats;
    if (acceptGroups !== undefined) FILTER_CONFIG.acceptGroups = acceptGroups;
    if (acceptChannels !== undefined) FILTER_CONFIG.acceptChannels = acceptChannels;
    
    console.log('🔧 Filtros atualizados:', FILTER_CONFIG);
    
    res.json({ 
        success: true, 
        filters: FILTER_CONFIG 
    });
});

app.get('/', (req, res) => {
    res.json({ 
        status: 'running',
        connected: isConnected,
        webhook: webhookUrl,
        activeSessions: userSessions.size
    });
});

// ==========================================
// INICIAR SERVIDOR
// ==========================================
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
    console.log(`\n🚀 ========================================`);
    console.log(`   Servidor WhatsApp Bot rodando!`);
    console.log(`   URL: http://localhost:${PORT}`);
    console.log(`   Webhook N8N: ${webhookUrl || 'NÃO CONFIGURADO'}`);
    console.log(`========================================`);
    console.log(`📋 FILTROS ATIVOS:`);
    console.log(`   💬 Conversas privadas: ${FILTER_CONFIG.acceptPrivateChats ? '✅ SIM' : '❌ NÃO'}`);
    console.log(`   👥 Grupos: ${FILTER_CONFIG.acceptGroups ? '✅ SIM' : '❌ NÃO'}`);
    console.log(`   📢 Canais: ${FILTER_CONFIG.acceptChannels ? '✅ SIM' : '❌ NÃO'}`);
    console.log(`========================================`);
    console.log(`🧠 CONTROLE DE SESSÃO:`);
    console.log(`   ⏱️ Timeout: 30 minutos`);
    console.log(`   📊 Sessões ativas: 0`);
    console.log(`========================================\n`);
    console.log('📱 Conectando ao WhatsApp...\n');
    connectToWhatsApp();
});
