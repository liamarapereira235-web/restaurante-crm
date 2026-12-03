// Transcreve áudios (mensagens de voz) para texto usando o Whisper do Groq.
// Precisa da variável GROQ_API_KEY (console.groq.com). Sem ela, a Clara pede para o cliente escrever.
async function transcribe(buffer, mime = 'audio/ogg') {
  if (!process.env.GROQ_API_KEY) return null;
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime.split(';')[0] }), 'audio.ogg');
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'pt');
  form.append('response_format', 'json');
  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Transcrição HTTP ${res.status}`);
  return (data.text || '').trim() || null;
}

module.exports = { transcribe };
