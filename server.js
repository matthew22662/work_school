import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-5.6';
const OPENAI_TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe';
const MAX_BODY = 25 * 1024 * 1024;

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Файл слишком большой. Максимум 25 МБ.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function splitBuffer(buffer, separator) {
  const parts = [];
  let start = 0;
  let index;
  while ((index = buffer.indexOf(separator, start)) !== -1) {
    parts.push(buffer.subarray(start, index));
    start = index + separator.length;
  }
  parts.push(buffer.subarray(start));
  return parts;
}

function parseMultipart(buffer, contentType) {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!match) throw new Error('Не удалось определить формат загрузки.');
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  const rawParts = splitBuffer(buffer, boundary);
  const fields = {};
  const files = {};

  for (let part of rawParts) {
    if (!part.length) continue;
    if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2);
    if (part.subarray(-2).toString() === '\r\n') part = part.subarray(0, -2);
    if (part.subarray(-2).toString() === '--') part = part.subarray(0, -2);
    if (!part.length) continue;

    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd === -1) continue;
    const headerText = part.subarray(0, headerEnd).toString('utf8');
    let body = part.subarray(headerEnd + 4);
    if (body.subarray(-2).toString() === '\r\n') body = body.subarray(0, -2);

    const disposition = headerText.match(/content-disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i);
    if (!disposition) continue;
    const name = disposition[1];
    const filename = disposition[2];
    const typeMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);
    const contentTypeValue = typeMatch ? typeMatch[1].trim() : 'application/octet-stream';

    if (filename !== undefined && filename !== '') {
      files[name] = { filename, contentType: contentTypeValue, buffer: body };
    } else {
      fields[name] = body.toString('utf8');
    }
  }
  return { fields, files };
}

function extractOutputText(data) {
  if (typeof data?.output_text === 'string') return data.output_text;
  const texts = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if (typeof content?.text === 'string') texts.push(content.text);
      if (typeof content?.value === 'string') texts.push(content.value);
    }
  }
  return texts.join('\n').trim();
}

async function openAIResponse({ instructions, input, reasoning = 'low' }) {
  if (!OPENAI_API_KEY) throw new Error('OPENAI_API_KEY не настроен на сервере.');
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      reasoning: { effort: reasoning },
      instructions,
      input,
    }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error?.message || `Ошибка OpenAI API: ${response.status}`);
  }
  return extractOutputText(data) || 'Ответ получен, но текст не найден.';
}

async function transcribeAudio(file) {
  if (!OPENAI_API_KEY) throw new Error('OPENAI_API_KEY не настроен на сервере.');
  const form = new FormData();
  form.append('model', OPENAI_TRANSCRIBE_MODEL);
  form.append('file', new Blob([file.buffer], { type: file.contentType || 'audio/webm' }), file.filename || 'recording.webm');
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: form,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || `Ошибка распознавания: ${response.status}`);
  return data.text || '';
}

function homeworkInstructions(mode, subject) {
  const modeRule = mode === 'answer'
    ? 'Дай полное готовое решение, но обязательно покажи ключевые действия, чтобы ученик мог проверить ответ.'
    : 'Работай как терпеливый репетитор: сначала объясни идею простыми словами, затем реши по шагам и в конце дай ответ.';
  return `Ты — ИИ-репетитор для ученика 7 класса. Предмет: ${subject || 'определи сам'}. ${modeRule}
Правила:
1. Прочитай условие с изображения, PDF или текста максимально точно.
2. Если часть задания неразборчива, перечисли, что удалось распознать, и не выдумывай данные.
3. Используй обозначения и методы, понятные семикласснику.
4. Для математики и физики записывай: дано, формула/правило, подстановка, вычисления, ответ.
5. Для языков объясняй правило и показывай исправленный вариант.
6. Для гуманитарных предметов дай структурированный ответ, тезисы и короткий вывод.
7. Не утверждай, что ответ гарантированно безошибочен: предложи сверить исходное условие.
Отвечай на русском языке, используй короткие заголовки и аккуратные списки.`;
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      aiConfigured: Boolean(OPENAI_API_KEY),
      model: OPENAI_API_KEY ? OPENAI_MODEL : null,
      transcriptionModel: OPENAI_API_KEY ? OPENAI_TRANSCRIBE_MODEL : null,
    });
  }

  if (url.pathname === '/api/notes' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
      const transcript = String(body.transcript || '').trim();
      const subject = String(body.subject || 'Общий урок');
      if (!transcript) return sendJson(res, 400, { error: 'Добавь текст лекции или запись.' });
      const result = await openAIResponse({
        instructions: `Ты превращаешь расшифровку школьного урока в качественный конспект для 7 класса. Предмет: ${subject}. Сохрани важные определения, правила, формулы, даты, имена и причинно-следственные связи. Убери повторы и слова-паразиты. Структура: тема, главное, термины, формулы/правила, примеры, что выучить, 5 вопросов для самопроверки. Отвечай на русском.`,
        input: transcript,
        reasoning: 'low',
      });
      return sendJson(res, 200, { transcript, notes: result });
    } catch (error) {
      return sendJson(res, error.message.includes('OPENAI_API_KEY') ? 503 : 500, { error: error.message });
    }
  }

  if (url.pathname === '/api/transcribe' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { fields, files } = parseMultipart(body, req.headers['content-type'] || '');
      const audio = files.audio;
      if (!audio) return sendJson(res, 400, { error: 'Аудиозапись не найдена.' });
      const transcript = await transcribeAudio(audio);
      const subject = fields.subject || 'Общий урок';
      const notes = await openAIResponse({
        instructions: `Ты превращаешь запись урока по предмету «${subject}» в понятный конспект для 7 класса. Удали повторы, сохрани определения, формулы, даты и примеры. Структура: тема, ключевые идеи, определения, формулы/правила, примеры, что выучить, вопросы для самопроверки. Отвечай на русском языке.`,
        input: transcript,
        reasoning: 'low',
      });
      return sendJson(res, 200, { transcript, notes });
    } catch (error) {
      return sendJson(res, error.message.includes('OPENAI_API_KEY') ? 503 : 500, { error: error.message });
    }
  }

  if (url.pathname === '/api/homework' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { fields, files } = parseMultipart(body, req.headers['content-type'] || '');
      const taskText = String(fields.task || '').trim();
      const subject = String(fields.subject || 'Определи предмет');
      const mode = String(fields.mode || 'explain');
      const file = files.file;
      if (!file && !taskText) return sendJson(res, 400, { error: 'Загрузи фото/PDF или вставь условие задания.' });

      const content = [];
      if (file) {
        const base64 = file.buffer.toString('base64');
        if (file.contentType.startsWith('image/')) {
          content.push({
            type: 'input_image',
            image_url: `data:${file.contentType};base64,${base64}`,
            detail: 'high',
          });
        } else {
          content.push({
            type: 'input_file',
            filename: file.filename || 'homework.pdf',
            file_data: `data:${file.contentType};base64,${base64}`,
            detail: file.contentType === 'application/pdf' ? 'high' : undefined,
          });
        }
      }
      content.push({
        type: 'input_text',
        text: taskText || 'Распознай все задания в файле и реши их по порядку.',
      });

      const solution = await openAIResponse({
        instructions: homeworkInstructions(mode, subject),
        input: [{ role: 'user', content }],
        reasoning: mode === 'answer' ? 'medium' : 'low',
      });
      return sendJson(res, 200, { solution });
    } catch (error) {
      return sendJson(res, error.message.includes('OPENAI_API_KEY') ? 503 : 500, { error: error.message });
    }
  }

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req, 2 * 1024 * 1024)).toString('utf8') || '{}');
      const question = String(body.question || '').trim();
      const subject = String(body.subject || 'Любой предмет');
      if (!question) return sendJson(res, 400, { error: 'Напиши вопрос.' });
      const answer = await openAIResponse({
        instructions: `Ты — доброжелательный репетитор для 7 класса. Предмет: ${subject}. Объясняй простыми словами, приводи один понятный пример, а затем один вопрос для самопроверки. Если ученик просит решить задачу, показывай ход решения. Отвечай на русском языке.`,
        input: question,
        reasoning: 'low',
      });
      return sendJson(res, 200, { answer });
    } catch (error) {
      return sendJson(res, error.message.includes('OPENAI_API_KEY') ? 503 : 500, { error: error.message });
    }
  }

  return sendJson(res, 404, { error: 'API-метод не найден.' });
}

function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(publicDir, safePath);
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(publicDir, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': mimeTypes[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'microphone=(self)',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { error: 'Внутренняя ошибка сервера.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Класс 7 AI запущен: http://localhost:${PORT}`);
  console.log(`ИИ: ${OPENAI_API_KEY ? 'подключён' : 'не настроен (нужен OPENAI_API_KEY)'}`);
});
