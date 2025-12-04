const Imap = require('imap');
const { simpleParser } = require('mailparser');
const fetch = require('node-fetch');
const http = require('http');

// Configurazione da variabili ambiente Railway
const CONFIG = {
  pec_email: process.env.PEC_EMAIL,
  pec_password: process.env.PEC_PASSWORD,
  casella_pec_id: process.env.CASELLA_PEC_ID,
  webhook_url: process.env.WEBHOOK_URL,
  webhook_secret: process.env.WEBHOOK_SECRET,
  check_interval: parseInt(process.env.CHECK_INTERVAL || '300000')
};

let imapConnection = null;
let lastSyncResult = { success: true, new_emails: 0, timestamp: null };

// Server HTTP per sync manuale
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  if (req.url === '/sync-now' && req.method === 'POST') {
    console.log('🔄 Sincronizzazione manuale richiesta...');
    forceSync()
      .then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      })
      .catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      });
  } else if (req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ 
      running: true, 
      email: CONFIG.pec_email,
      lastSync: lastSyncResult 
    }));
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ service: 'PEC Sync', status: 'running' }));
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🌐 HTTP Server attivo su porta ${PORT}`);
});

function forceSync() {
  return new Promise((resolve, reject) => {
    const imap = new Imap({
      user: CONFIG.pec_email,
      password: CONFIG.pec_password,
      host: 'imaps.pec.aruba.it',
      port: 993,
      tls: true,
      tlsOptions: { rejectUnauthorized: false }
    });

    imap.once('ready', () => {
      checkNewEmailsPromise(imap)
        .then(result => {
          imap.end();
          resolve(result);
        })
        .catch(err => {
          imap.end();
          reject(err);
        });
    });

    imap.once('error', reject);
    imap.connect();
  });
}

function checkNewEmailsPromise(imap) {
  return new Promise((resolve, reject) => {
    imap.openBox('INBOX', false, (err, box) => {
      if (err) return reject(err);

      const since = new Date();
      since.setDate(since.getDate() - 7);
      
      imap.search(['UNSEEN', ['SINCE', since]], (err, results) => {
        if (err) return reject(err);
        
        if (!results.length) {
          lastSyncResult = { success: true, new_emails: 0, timestamp: new Date().toISOString() };
          return resolve(lastSyncResult);
        }

        let processed = 0;
        const total = results.length;
        
        const f = imap.fetch(results, { bodies: '', markSeen: true });
        
        f.on('message', (msg) => {
          msg.on('body', (stream) => {
            simpleParser(stream, async (err, parsed) => {
              if (!err) await sendToWebhook(parsed);
              processed++;
            });
          });
        });

        f.once('end', () => {
          setTimeout(() => {
            lastSyncResult = { success: true, new_emails: total, timestamp: new Date().toISOString() };
            resolve(lastSyncResult);
          }, 1000);
        });
      });
    });
  });
}

function connectIMAP() {
  imapConnection = new Imap({
    user: CONFIG.pec_email,
    password: CONFIG.pec_password,
    host: 'imaps.pec.aruba.it',
    port: 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: false }
  });

  imapConnection.once('ready', () => {
    console.log('✅ Connesso a Aruba PEC');
    checkNewEmails(imapConnection);
  });

  imapConnection.once('error', (err) => {
    console.error('❌ Errore IMAP:', err.message);
    setTimeout(connectIMAP, 60000);
  });

  imapConnection.once('end', () => {
    console.log('Connessione chiusa, riconnessione...');
    setTimeout(connectIMAP, 10000);
  });

  imapConnection.connect();
}

function checkNewEmails(imap) {
  imap.openBox('INBOX', false, (err, box) => {
    if (err) {
      console.error('Errore apertura INBOX:', err);
      return;
    }

    const since = new Date();
    since.setDate(since.getDate() - 7);
    
    imap.search(['UNSEEN', ['SINCE', since]], (err, results) => {
      if (err || !results.length) {
        console.log(`📭 Nessuna nuova email (${new Date().toLocaleString('it-IT')})`);
        scheduleNextCheck(imap);
        return;
      }

      console.log(`📬 Trovate ${results.length} nuove email`);
      
      const f = imap.fetch(results, { bodies: '', markSeen: true });
      
      f.on('message', (msg) => {
        msg.on('body', (stream) => {
          simpleParser(stream, async (err, parsed) => {
            if (err) return console.error('Errore parsing:', err);
            await sendToWebhook(parsed);
          });
        });
      });

      f.once('end', () => {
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
