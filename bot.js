require("dotenv").config()
const TelegramBot = require('node-telegram-bot-api');
const fs = require('fs');
const https = require('https');
const axios = require('axios');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const ffmpegPath = require('ffmpeg-static');

const execPromise = promisify(exec);

// ========================================
// KONFIGURATSIYA
// ========================================
const BOT_TOKEN = process.env.BOT_TOKEN;
const WIT_AI_TOKEN = process.env.WIT_AI_TOKEN;

// Bot yaratish
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// Questions ma'lumotlarini yuklash
const questionsData = JSON.parse(fs.readFileSync('./questions.json', 'utf8'));

// User sessiyalarini saqlash
const userSessions = new Map();

// ========================================
// HELPER FUNKSIYALAR
// ========================================

// Random savol tanlash
function getRandomQuestion() {
  const randomTopic = questionsData.topics[Math.floor(Math.random() * questionsData.topics.length)];
  const randomQuestion = randomTopic.questions[Math.floor(Math.random() * randomTopic.questions.length)];
  
  return {
    topic: randomTopic.topic,
    question: randomQuestion
  };
}

// Audio faylni Telegram'dan yuklab olish
async function downloadAudioFile(fileId) {
  try {
    const file = await bot.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
    
    return new Promise((resolve, reject) => {
      https.get(fileUrl, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', reject);
      });
    });
  } catch (error) {
    console.error('Audio yuklab olishda xatolik:', error);
    throw error;
  }
}

// OGG faylni WAV formatiga o'tkazish (FFmpeg bilan)
async function convertOggToWav(oggBuffer) {
  const tempOggPath = path.join(__dirname, `temp_${Date.now()}.ogg`);
  const tempWavPath = path.join(__dirname, `temp_${Date.now()}.wav`);
  
  try {
    // 1. OGG faylni saqlash
    fs.writeFileSync(tempOggPath, oggBuffer);
    
    // 2. FFmpeg bilan WAV ga konvertatsiya
    // -ar 16000: sample rate 16kHz (Wit.ai uchun optimal)
    // -ac 1: mono channel
    // -acodec pcm_s16le: WAV format
    const command = `"${ffmpegPath}" -i "${tempOggPath}" -ar 16000 -ac 1 -acodec pcm_s16le "${tempWavPath}"`;
    
    await execPromise(command);
    
    // 3. WAV faylni o'qish
    const wavBuffer = fs.readFileSync(tempWavPath);
    
    // 4. Temp fayllarni o'chirish
    fs.unlinkSync(tempOggPath);
    fs.unlinkSync(tempWavPath);
    
    return wavBuffer;
  } catch (error) {
    // Xatolik bo'lsa ham temp fayllarni o'chirish
    if (fs.existsSync(tempOggPath)) fs.unlinkSync(tempOggPath);
    if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
    
    console.error('OGG to WAV konvertatsiya xatolik:', error);
    throw new Error('Audio formatni o\'zgartirishda xatolik');
  }
}

// Wit.ai bilan audio to text (WAV format)
async function convertAudioToText(wavBuffer) {
  try {
    const response = await axios.post(
      'https://api.wit.ai/speech?v=20260214',
      wavBuffer,
      {
        headers: {
          Authorization: `Bearer ${WIT_AI_TOKEN}`,
          'Content-Type': 'audio/wav',
        },
        responseType: 'text',
      }
    );
    // 1. Barcha bo'laklarni bitta matnga birlashtiramiz
    const rawData = response.data;
    // 2. Fragmentlangan JSONlarni yopishtirish (eng muhim qismi)
    // Wit.ai ba'zan bitta ob'ektni bir necha bo'lakda yuboradi. 
    // Biz ularni bitta qilib yopishtiramiz va haqiqiy JSON chegaralaridan ajratamiz.
    const cleanData = rawData.replace(/\n/g, ' '); // Yangi qatorlarni olib tashlaymiz
    // JSON ob'ektlarini topish (is_final yoki text maydoni borlarini)
    const jsonChunks = cleanData.match(/\{.*?\}/g) || [];
    let resultText = "";
    // 3. Oxiridan boshlab eng to'liq matnni qidiramiz
    // Sizning logingizda FINAL_TRANSCRIPTION yoki is_final:true bor qator kerak
    for (let i = jsonChunks.length - 1; i >= 0; i--) {
      try {
        // Ba'zi chunklar chala bo'lishi mumkin, shuning uchun "}" qo'shib tekshiramiz
        let chunk = jsonChunks[i];
        // Agar chunkda "text" so'zi bo'lsa, uni parse qilishga urinib ko'ramiz
        if (chunk.includes('"text"')) {
          const obj = JSON.parse(chunk);
          if (obj.text) {
            resultText = obj.text;
            // Agar bu final bo'lsa, qidirishni to'xtatamiz
            if (obj.is_final || obj.type === "FINAL_TRANSCRIPTION") {
              break;
            }
          }
        }
      } catch (e) {
        // Agar JSON buzilgan bo'lsa, keyingi chunkka o'tamiz
        continue;
      }
    }
    // 4. Agarda Regex topa olmasa (murakkab fragmentatsiya bo'lsa), 
    // matnni "qo'pol" usulda sug'urib olamiz
    if (!resultText) {
      const lastTextMatch = rawData.match(/"text"\s*:\s*"(.*?)"/g);
      if (lastTextMatch) {
        const lastEntry = lastTextMatch[lastTextMatch.length - 1];
        resultText = lastEntry.split(':')[1].replace(/"/g, '').trim();
      }
    }
    if (!resultText) {
      throw new Error("Nutqni tahlil qilib bo'lmadi");
    }
    return resultText;
  } catch (error) {
    console.error('Wit.ai Detail Error:', error.message);
    throw error;
  }
}


// ========================================
// BOT COMMANDALARI
// ========================================

// /start commandasi
bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  const welcomeMessage = `
🎓 <b>IELTS Speaking Practice Bot</b>

Assalomu alaykum! Men sizga IELTS Speaking Part 1 mashq qilishda yordam beraman.

<b>📋 Qanday ishlaydi:</b>
1️⃣ /savol - Random IELTS savol oling
2️⃣ Savolga audio xabar bilan javob bering
3️⃣ Kamida 1 minut gapiring
4️⃣ Men javobingizni textga o'giraman

<b>🎯 Buyruqlar:</b>
/savol - Random savol olish
/help - Yordam
/about - Bot haqida

Tayyor bo'lsangiz, /savol yozing! 🚀
  `;
  
  bot.sendMessage(chatId, welcomeMessage, { parse_mode: 'HTML' });
});

// /help commandasi
bot.onText(/\/help/, (msg) => {
  const chatId = msg.chat.id;
  const helpMessage = `
📖 <b>YORDAM - IELTS Speaking Bot</b>

<b>📱 Qanday foydalanish:</b>

1. <b>/savol</b> yozing
   → Bot sizga random IELTS savol beradi

2. <b>Audio javob</b> yuboring
   → Voice message (audio xabar) bosing
   → Kamida 30 sekund gapiring
   → To'liq jumlalarda javob bering

3. <b>Natija</b>
   → Bot javobingizni textga o'giradi
   → Guruhda barchaga ko'rinadi

<b>💡 Maslahatlar:</b>
✅ Tiniq va ravon gapiring
✅ Misollar keltiring
✅ To'liq jumlalarda javob bering
✅ Natural speaking tezligida

<b>⚠️ Eslatma:</b>
• Faqat voice message qabul qilinadi
• Minimum 30 sekund

Savollar bo'lsa, /about ga o'ting!
  `;
  
  bot.sendMessage(chatId, helpMessage, { parse_mode: 'HTML' });
});

// /about commandasi
bot.onText(/\/about/, (msg) => {
  const chatId = msg.chat.id;
  const aboutMessage = `
ℹ️ <b>BOT HAQIDA</b>

<b>🎓 Maqsad:</b>
IELTS Speaking Part 1 mashq qilish va javoblarni text ko'rinishida olish.

• Savol bazasi: 12 topic, 80+ savol

<b>📊 Savollar topiklari:</b>
• Work & Studies
• Home & Hometown
• Music & Friends
• Sport & Technology
• Weather & Food
• Travel & Reading
• va boshqalar...

<b>🆓 Bepul:</b>
• Bot mutlaqo bepul
• Cheksiz foydalanish
• Hech qanday limit yo'q

<b>☕ Kofe olib bermoqchimisiz:</b>
https://tirikchilik.uz/pratov

Savollar? Takliflar? Bog'laning! 📞
• @pratoff - DM
• ig.me/xpratov - Instagram
  `;
  
  bot.sendMessage(chatId, aboutMessage, { parse_mode: 'HTML' });
});

// /savol commandasi
bot.onText(/\/savol/, (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const userName = msg.from.first_name || msg.from.username || 'User';
  
  // Random savol olish
  const { topic, question } = getRandomQuestion();
  
  // User sessiyasini saqlash
  userSessions.set(userId, {
    chatId: chatId,
    question: question,
    topic: topic,
    timestamp: Date.now(),
    userName: userName
  });
  
  const questionMessage = `
🎯 <b>Topic:</b> ${topic}
⏱ <b>Minimum:</b> 30 sekund

❓ <b>Question:</b> <i>${question}</i>

  `;
  
  bot.sendMessage(chatId, questionMessage, { parse_mode: 'HTML' });
});

// ========================================
// AUDIO HANDLER
// ========================================

bot.on('voice', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const userName = msg.from.first_name || msg.from.username || 'User';
  const duration = msg.voice.duration;
  
  // User sessiyasini tekshirish
  const session = userSessions.get(userId);
  
  if (!session) {
    bot.sendMessage(chatId, '❌ Avval /savol commandasi bilan savol oling!');
    return;
  }
  
  // Audio davomiyligini tekshirish (60 sekund minimum)
  if (duration < 30) {
    bot.sendMessage(chatId, 
      `⏱ <b>Audio juda qisqa!</b>\n\n` +
      `Sizning audio: ${duration} sekund\n` +
      `Kerakli: kamida 30 sekund\n\n` +
      `Yana bir bor urinib ko'ring! 🎤`, 
      {
        parse_mode: 'HTML',
        reply_to_message_id: msg.message_id
      }
    );
    return;
  }
  
  // Processing xabari
  const processingMsg = await bot.sendMessage(chatId, 
    '⏳ Audio qayta ishlanmoqda...\n\n', 
    {
      reply_to_message_id: msg.message_id
    }
  );
  
  try {
    // 1. Audio faylni yuklab olish (OGG format)
    const oggBuffer = await downloadAudioFile(msg.voice.file_id);
    
    const wavBuffer = await convertOggToWav(oggBuffer);
    
    // 3. WAV ni Wit.ai ga yuborish
    await bot.editMessageText(
      '⏳ Audio textga aylantirilmoqda...\n\n',
      {
        chat_id: chatId,
        message_id: processingMsg.message_id
      }
    );
    
    const transcription = await convertAudioToText(wavBuffer);
    
    // 4. Natijani formatlash va yuborish
    const minutes = Math.floor(duration / 60);
    const seconds = duration % 60;
    const timeString = `${minutes}:${seconds.toString().padStart(2, '0')}`;
    
    const resultMessage = `
👤 <b>${userName}</b>
❓ <b>Question:</b> ${session.question}
⏱ <b>Audio duration:</b> ${timeString} minut

📝 <b>Your answer (Transcription):</b>
"<i>${transcription}</i>"
    `;
    
    // Processing xabarini o'chirish
    await bot.deleteMessage(chatId, processingMsg.message_id);
    
    // Natijani yuborish
    await bot.sendMessage(chatId, resultMessage, { 
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id 
    });
    
  } catch (error) {
    console.error('Xatolik:', error);
    
    // Processing xabarini o'chirish
    try {
      await bot.deleteMessage(chatId, processingMsg.message_id);
    } catch (e) {
      // Ignore delete errors
    }
    
    // Xatolik haqida xabar
    bot.sendMessage(chatId, 
      '❌ <b>Audio qayta ishlashda xatolik yuz berdi</b>\n\n' +
      'Iltimos, qaytadan urinib ko\'ring yoki:\n' +
      '• Internetingizni tekshiring\n' +
      '• Tiniqroq gapiring\n' +
      '• Shovqin kam bo\'lsin\n\n' +
      'Muammo davom etsa, /help ga murojaat qiling.',
      {
        parse_mode: 'HTML',
        reply_to_message_id: msg.message_id
      }
    );
  }
});

// Audio (file type) xabarlarni rad etish
bot.on('audio', (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(chatId, 
    'ℹ️ <b>Noto\'g\'ri format</b>\n\n' +
    'Iltimos, <b>voice message</b> (audio xabar) yuboring.\n' +
    'Telegram\'da mikrofon tugmasini bosib gapiring.\n\n' +
    'Oddiy audio fayl emas! 🎤',
    {
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id
    }
  );
});

// ========================================
// ERROR HANDLING
// ========================================

bot.on('polling_error', (error) => {
  console.error('Polling xatolik:', error);
});

process.on('unhandledRejection', (error) => {
  console.error('Unhandled rejection:', error);
});

// ========================================
// START MESSAGE
// ========================================