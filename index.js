const Imap = require('imap');
const { simpleParser } = require('mailparser');
const fetch = require('node-fetch');

// Configurazione da variabili ambiente Railway
const CONFIG = {
  pec_email: process.env.PEC_EMAIL,
  pec_password: process.env.PEC_PASSWORD,
  casella_pec_id: process.env.CASELLA_PEC_ID,
  webhook_url: process.env.WEBHOOK_URL,
  webhook_secret: process.env.WEBHOOK_SECRET,
  check_interval: parseInt(process.env.CHECK_INTERVAL || '300000') // 5 minuti default
};

function connectIMAP() {
  const imap = new Imap({
    user: CONFIG.pec_email,
    password: CONFIG.pec_password,
    host: 'imaps.pec.aruba.it',
    port: 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: false }
  });

  imap.once('ready', () => {
    console.log('✅ Connesso a Aruba PEC');
    checkNewEmails(imap);
  });

  imap.once('error', (err) => {
    console.error('❌ Errore IMAP:', err.message);
    setTimeout(connectIMAP, 60000); // Riprova dopo 1 minuto
  });

  imap.once('end', () => {
    console.log('Connessione chiusa, riconnessione...');
    setTimeout(connectIMAP, 10000);
  });

  imap.connect();
}

function checkNewEmails(imap) {
  imap.openBox('INBOX', false, (err, box) => {
    if (err) {
      console.error('Errore apertura INBOX:', err);
      return;
    }

    // Cerca email non lette degli ultimi 7 giorni
    const since = new Date();
    since.setDate(since.getDate() - 7);
    
    imap.search(['UNSEEN', ['SINCE', since]], (err, results) => {
      if (err || !results.length) {
        console.log(`📭 Nessuna nuova email (${new Date().toLocaleString('it-IT')})`);
        scheduleNextCheck(imap);
        return;
      }

      console.log(`📬 Trovate ${results.length} nuove email`);
      
      const fetch = imap.fetch(results, { bodies: '', markSeen: true });
      
      fetch.on('message', (msg) => {
        msg.on('body', (stream) => {
          simpleParser(stream, async (err, parsed) => {
            if (err) return console.error('Errore parsing:', err);
            await sendToWebhook(parsed);
          });
        });
      });

      fetch.once('end', () => {
        scheduleNextCheck(imap);
      });
    });
  });
}

async function sendToWebhook(email) {
  try {
    const payload = {
      casella_pec_id: CONFIG.casella_pec_id,
      message_id: email.messageId || `${Date.now()}`,
      mittente: email.from?.text || '',
      mittente_pec: email.from?.value?.[0]?.address || '',
      oggetto: email.subject || '(Nessun oggetto)',
      corpo_email: email.html || email.text || '',
      data_ricezione: email.date?.toISOString() || new Date().toISOString(),
      allegati: (email.attachments || []).map(a => ({
        nome_file: a.filename,
        tipo: a.contentType,
        dimensione: a.size
      }))
    };

    const response = await fetch(CONFIG.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-secret': CONFIG.webhook_secret
      },
      body: JSON.stringify(payload)
    });

    const result = await response.json();
    
    if (result.success) {
      console.log(`✅ Protocollato: ${result.numero_protocollo} - ${email.subject}`);
    } else {
      console.log(`⏭️ ${result.message || result.error}`);
    }
  } catch (error) {
    console.error('❌ Errore webhook:', error.message);
  }
}

function scheduleNextCheck(imap) {
  setTimeout(() => checkNewEmails(imap), CONFIG.check_interval);
}

// Avvio
console.log('🚀 PEC Sync Service avviato');
console.log(`📧 Email: ${CONFIG.pec_email}`);
console.log(`⏱️ Intervallo: ${CONFIG.check_interval / 1000}s`);
connectIMAP();
