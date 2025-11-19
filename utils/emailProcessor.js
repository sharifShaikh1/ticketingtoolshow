

const imaps = require('imap-simple');
const axios = require('axios');
const { simpleParser } = require('mailparser');

const processEmails = async () => {
  const config = {
    imap: {
      user: process.env.EMAIL_USER,
      password: process.env.EMAIL_PASS,
      host: 'imap.gmail.com',
      port: 993,
      tls: true,
      authTimeout: 3000
    }
  };

  try {
    const connection = await imaps.connect(config);
    await connection.openBox('INBOX');
    const searchCriteria = ['UNSEEN'];
    const fetchOptions = {
      bodies: ['HEADER', 'TEXT', ''],
      markSeen: true
    };

    const messages = await connection.search(searchCriteria, fetchOptions);

    for (const item of messages) {
      const all = item.parts.find(part => part.which === '');
      const id = item.attributes.uid;
      const idHeader = 'Imap-Id: ' + id + '\r\n';

      const mail = await simpleParser(idHeader + all.body);

      const senderEmail = mail.from.value[0].address;
      const subject = mail.subject;
      const body = mail.text;

      try {
        await axios.post('https://app.netcovet.com/api/tickets/create-from-email'|| 'http://localhost:8021/api/tickets/create-from-email', {
          senderEmail,
          subject,
          body
        });
        console.log(`Successfully processed email from ${senderEmail}`);
      } catch (error) {
        console.error(`Error sending email data to ticket creation route: ${error.message}`);
      }
    }

    connection.end();
    return { success: true, message: 'Email processing complete.' };
  } catch (error) {
    console.error(`Error processing emails: ${error.message}`);
    return { success: false, message: 'Error processing emails.' };
  }
};

module.exports = { processEmails };

