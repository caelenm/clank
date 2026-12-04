#!/usr/bin/env python3
"""clank's speech service: local speech-to-text and text-to-speech behind OpenAI-style routes.

    POST /v1/audio/transcriptions   audio (raw body, or multipart with a `file` field) -> {"text": ...}
    POST /v1/audio/speech           {"input", "voice", "speed", "response_format"} -> audio
    GET  /v1/models                 the models, whether they are on disk, and whether they are loaded
    GET  /v1/voices                 the text-to-speech voices
    GET  /health                    ok

Runs as uid 1000 on the `voice` network only: the gateway is the one client, and nothing here can
reach anything else. Models are folders under /models that the gateway downloaded and verified
(a `.complete` file marks a finished download). Nothing is loaded until a request needs it, and a
model left idle for CLANK_SPEECH_IDLE_MIN minutes is unloaded again.

sherpa-onnx runs the models, on an NVIDIA GPU when Umbrel gave clank one (CUDA; x86-64 images),
otherwise on the CPU. Speech-to-text: NVIDIA Parakeet TDT 0.6B v3 (int8), or Whisper large-v3-turbo
(full precision, for GPUs). Text-to-speech: Kokoro-82M v1.0, int8 or full precision. Of the
downloaded models, the GPU uses the larger ones and the CPU the int8 ones. ffmpeg decodes whatever
the browser recorded.
"""
import gc
import io
import json
import os
import re
import subprocess
import sys
import threading
import time
import wave
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

MODELS = os.environ.get("CLANK_SPEECH_MODELS", "/models")
PORT = int(os.environ.get("PORT", "8000"))
IDLE = float(os.environ.get("CLANK_SPEECH_IDLE_MIN", "10")) * 60
THREADS = int(os.environ.get("CLANK_SPEECH_THREADS", "2"))
MAX_AUDIO = 25 * 1024 * 1024
MAX_TEXT = 4000

# Every model has to transcribe this clip, and say SELFTEST_WORD, before it answers a request (see
# Lazy._open). It is a copy of tests/fixtures/hello.wav, which the speech tests use too: the image
# build context leaves tests/ out.
SELFTEST = os.environ.get("CLANK_SPEECH_SELFTEST", "/opt/speech/selftest.wav")
SELFTEST_WORD = "hello"

# Whisper is multilingual, so it needs to be told what to expect. sherpa-onnx's C++ calls exit(-1)
# on a language it doesn't know, which would take the whole service down, so only a code from
# whisper's own table is ever passed on. The env var is the escape hatch for a non-English box.
LANGUAGE = os.environ.get("CLANK_SPEECH_LANGUAGE", "en").strip().lower()
WHISPER_LANGUAGES = set(
    "af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw he "
    "hi hr ht hu hy id is it ja jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl "
    "nn no oc pa pl ps pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz "
    "vi yi yo zh yue".split()
)

STT_ID = "parakeet-tdt-0.6b-v3"
TTS_ID = "kokoro-82m-v1.0"
WHISPER_ID = "whisper-large-v3-turbo"
KOKORO_FULL_ID = "kokoro-82m-v1.0-fp32"

# Kokoro v1.0's speaker table (the model's id2speaker metadata). Only the English voices are offered:
# the others need their own language's front end.
KOKORO_SPEAKERS = (
    "af_alloy af_aoede af_bella af_heart af_jessica af_kore af_nicole af_nova af_river af_sarah af_sky "
    "am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa "
    "bf_alice bf_emma bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis"
).split()
DEFAULT_VOICE = "af_heart"


def log(*args):
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), *args, file=sys.stderr, flush=True)


def gpu_name():
    """The NVIDIA GPU this container can use (Umbrel's GPU permission adds it), or None."""
    if os.environ.get("CLANK_SPEECH_PROVIDER") == "cpu" or not os.path.exists("/dev/nvidiactl"):
        return None
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=10)
        name = out.stdout.strip().splitlines()[0] if out.returncode == 0 and out.stdout.strip() else None
    except (OSError, subprocess.SubprocessError):
        name = None
    return name


def cuda_build():
    try:
        import sherpa_onnx

        return os.path.exists(os.path.join(os.path.dirname(sherpa_onnx.__file__), "lib", "libonnxruntime_providers_cuda.so"))
    except ImportError:
        return False


GPU = gpu_name()
PROVIDER = "cuda" if GPU and cuda_build() else "cpu"


def present(model_id):
    return os.path.isfile(os.path.join(MODELS, model_id, ".complete"))


GPU_ERROR = re.compile(r"cuda|cublas|cudnn|cufft|curand|out of memory|CUDA_ERROR|device-side", re.IGNORECASE)


def gpu_error(e):
    """Whether an exception came from the GPU (onnxruntime's CudaCall, cuBLAS, cuDNN, GPU memory):
    the same model on the CPU will answer. Most often another app on the GPU (Ollama) holds its
    memory, so cuBLAS can't allocate its workspace."""
    return bool(GPU_ERROR.search(f"{type(e).__name__} {e}"))


def one_line(e, limit=200):
    """An exception as one short line for the UI (onnxruntime's messages carry a source path and a
    C++ signature)."""
    text = re.sub(r"\s+", " ", str(e)).strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


class Lazy:
    """One model: loaded on first use, unloaded after IDLE seconds without a request.

    Before its first answer it has to pass a self-check (see stt_self_check / tts_self_check): a
    model that loads but answers nonsense — a GPU build that disagrees with its weights, a
    conversion that lost its features — would otherwise be the answer to every request until
    someone noticed. A model that fails is left out (models() reports why) instead of being used.
    """

    def __init__(self, model_id, load, check=None):
        self.id = model_id
        self._load = load
        self._check = check
        self._value = None
        self._used = 0.0
        self._lock = threading.Lock()
        self.error = None
        self.selftest = None  # what the self-check heard, for Settings to show
        self._checked = False  # once per process: a re-load after an idle unload is the same file
        # Where it runs: the container's provider until the GPU fails it once, then the cpu for
        # as long as the container runs (an idle unload and re-load stays on the cpu).
        self.provider = PROVIDER

    def _to_cpu(self, why):
        log(f"{self.id} failed on {self.provider} ({why}); using the cpu")
        self.provider = "cpu"

    def _open(self):
        started = time.time()
        try:
            value = self._load(os.path.join(MODELS, self.id), self.provider)
        except Exception as e:  # noqa: BLE001
            if self.provider == "cpu":
                raise
            # CUDA didn't come up (driver too old, out of GPU memory): the CPU still works.
            self._to_cpu(one_line(e))
            value = self._load(os.path.join(MODELS, self.id), "cpu")
        log(f"loaded {self.id} in {time.time() - started:.1f}s ({self.provider})")
        if self._check and not self._checked:
            problem, self.selftest = self._check(value, self.id)
            self._checked = True
            if problem and self.provider != "cpu":
                # The same weights on the CPU are the useful second opinion: if they pass, the
                # GPU build (or the GPU) is what's wrong, not the model.
                self._to_cpu(f"self-check: {problem}")
                del value
                gc.collect()
                value = self._load(os.path.join(MODELS, self.id), "cpu")
                problem, self.selftest = self._check(value, self.id)
                if not problem:
                    log(f"{self.id} passed its self-check on the cpu; using the cpu")
            if problem:
                self.error = problem
                raise NotReady(f"{self.id} can't be used: {problem}. Remove it in Settings → Voice.")
        return value

    def use(self, fn):
        with self._lock:
            if self.error:
                raise NotReady(f"{self.id} can't be used: {self.error}. Remove it in Settings → Voice.")
            if not present(self.id):
                raise NotReady(f"{self.id} is not downloaded. Download it in Settings → Voice.")
            if self._value is None:
                self._value = self._open()
            self._used = time.time()
            try:
                return fn(self._value)
            except Exception as e:  # noqa: BLE001
                # The GPU failed mid-request (cuBLAS couldn't allocate because Ollama holds the
                # GPU's memory, a driver reset): answer this request, and the next ones, on the cpu.
                if self.provider == "cpu" or not gpu_error(e):
                    raise
                self._to_cpu(one_line(e))
                self._value = None
                gc.collect()
                self._value = self._open()
                return fn(self._value)
            finally:
                self._used = time.time()

    @property
    def loaded(self):
        return self._value is not None

    def sweep(self):
        with self._lock:
            if self._value is not None and (time.time() - self._used > IDLE or not present(self.id)):
                self._value = None
                gc.collect()
                log(f"unloaded {self.id}")


class NotReady(Exception):
    pass


class BadRequest(Exception):
    pass


def load_stt(path, provider):
    import sherpa_onnx

    return sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=f"{path}/encoder.int8.onnx",
        decoder=f"{path}/decoder.int8.onnx",
        joiner=f"{path}/joiner.int8.onnx",
        tokens=f"{path}/tokens.txt",
        model_type="nemo_transducer",
        num_threads=THREADS,
        provider=provider,
    )


def whisper_language():
    """The language Whisper should expect: CLANK_SPEECH_LANGUAGE when whisper knows it, else English."""
    if LANGUAGE in WHISPER_LANGUAGES:
        return LANGUAGE
    log(f"CLANK_SPEECH_LANGUAGE={LANGUAGE!r} is not a language whisper knows; using en")
    return "en"


def load_whisper(path, provider):
    import sherpa_onnx

    return sherpa_onnx.OfflineRecognizer.from_whisper(
        encoder=f"{path}/turbo-encoder.onnx",
        decoder=f"{path}/turbo-decoder.onnx",
        tokens=f"{path}/turbo-tokens.txt",
        # Say both out loud rather than take whatever the binding's defaults happen to be: the
        # language decides which token starts every decode, and an empty one makes sherpa run
        # language detection on the audio instead (which guesses). tail_paddings is the silence
        # whisper needs at the end to emit its end token; sherpa recommends 300 for a multilingual
        # model and its own -1 default is a different number in different versions.
        language=whisper_language(),
        task="transcribe",
        tail_paddings=300,
        num_threads=THREADS,
        provider=provider,
    )


def load_tts(path, provider, model="model.int8.onnx"):
    import sherpa_onnx

    # One engine per accent: American voices read with the US lexicon, British with the GB one.
    def engine(lexicon):
        return sherpa_onnx.OfflineTts(
            sherpa_onnx.OfflineTtsConfig(
                model=sherpa_onnx.OfflineTtsModelConfig(
                    kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                        model=f"{path}/{model}",
                        voices=f"{path}/voices.bin",
                        tokens=f"{path}/tokens.txt",
                        data_dir=f"{path}/espeak-ng-data",
                        lexicon=f"{path}/{lexicon}",
                    ),
                    num_threads=THREADS,
                    provider=provider,
                ),
                max_num_sentences=1,
            )
        )

    engines = {}

    def get(accent):
        if accent not in engines:
            engines[accent] = engine("lexicon-gb-en.txt" if accent == "gb" else "lexicon-us-en.txt")
        return engines[accent]

    return get


def decode(recognizer, samples, model_id):
    """One recording through a recognizer. Whisper takes at most 30 s at a time; Parakeet handles
    about 24 minutes in one pass, but memory grows with length, so long recordings go through in
    pieces either way."""
    parts = []
    step = 16000 * (28 if model_id == WHISPER_ID else 60)
    for start in range(0, samples.size, step):
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, samples[start : start + step])
        recognizer.decode_stream(stream)
        parts.append(stream.result.text.strip())
    return " ".join(p for p in parts if p)


def stt_self_check(recognizer, model_id):
    """(why this recognizer can't be trusted or None, what it heard). The reference clip has to
    come out as words.

    Every way this has gone wrong so far sounds the same from the outside — the transcript is
    plausible-looking nonsense — and none of them raises: a GPU build that disagrees with its
    weights, a conversion missing what the model expects, a decoder configured for the wrong
    language. Running one known clip through the real path catches all of them."""
    if not os.path.isfile(SELFTEST):
        log(f"no self-check clip at {SELFTEST}; not checking {model_id}")
        return None, None
    try:
        with open(SELFTEST, "rb") as f:
            samples = decode_audio(f.read())
    except Exception as e:  # noqa: BLE001
        # A clip that can't be read is clank's problem, not the model's: trust the model rather
        # than take dictation down over a broken test asset.
        log(f"self-check {model_id} could not run ({e!r}); using the model anyway")
        return None, None
    try:
        heard = decode(recognizer, samples, model_id).strip()
    except Exception as e:  # noqa: BLE001
        # The model itself failed (a CUDA error, a broken file): that is the model's problem.
        log(f"self-check {model_id} could not transcribe: {e!r}")
        return f"it could not transcribe ({one_line(e, 120)})", None
    log(f"self-check {model_id}: heard {heard!r}")
    if SELFTEST_WORD in heard.lower():
        return None, heard
    return f"it heard {heard!r} in the self-check clip, which says “{SELFTEST_WORD}”", heard


def tts_self_check(get, model_id):
    """(why this voice can't be trusted or None, what it produced): it has to say something
    audible, with no NaNs."""
    try:
        audio = get("us").generate("One two three.", sid=KOKORO_SPEAKERS.index(DEFAULT_VOICE), speed=1.0)
    except Exception as e:  # noqa: BLE001
        log(f"self-check {model_id} could not speak: {e!r}")
        why = re.sub(r"\s+", " ", str(e))[:120]
        return f"it could not speak ({why})", None
    samples = np.asarray(audio.samples, dtype=np.float32)
    if samples.size == 0:
        problem = "it generated no audio"
    elif not np.isfinite(samples).all():
        problem = "it generated NaNs"
    elif float(np.sqrt(np.mean(samples * samples))) < 1e-3:
        problem = "it generated silence"
    else:
        problem = None
    heard = f"{samples.size} samples at {audio.sample_rate} Hz, {problem or 'audible'}"
    log(f"self-check {model_id}: {heard}")
    return problem, heard


STT_MODELS = {STT_ID: Lazy(STT_ID, load_stt, stt_self_check), WHISPER_ID: Lazy(WHISPER_ID, load_whisper, stt_self_check)}
TTS_MODELS = {
    TTS_ID: Lazy(TTS_ID, load_tts, tts_self_check),
    KOKORO_FULL_ID: Lazy(KOKORO_FULL_ID, lambda p, pr: load_tts(p, pr, "model.onnx"), tts_self_check),
}


def order(models, gpu_first, cpu_first, wanted=None):
    """Which models to try, best first: the one asked for, then this hardware's order (the larger
    model on a GPU, the int8 one on a CPU)."""
    best = gpu_first if PROVIDER == "cuda" else cpu_first
    return list(dict.fromkeys(([wanted] if wanted in models else []) + best))


def first_usable(models, ids):
    """The first of `ids` that is downloaded and hasn't failed its self-check, or None."""
    return next((models[i] for i in ids if present(i) and not models[i].error), None)


def stt_model(wanted=None):
    ids = order(STT_MODELS, [WHISPER_ID, STT_ID], [STT_ID, WHISPER_ID], wanted)
    # Nothing usable: name the default anyway, so the answer says what is missing rather than 500.
    return first_usable(STT_MODELS, ids) or STT_MODELS[ids[0]]


def tts_model(wanted=None):
    ids = order(TTS_MODELS, [KOKORO_FULL_ID, TTS_ID], [TTS_ID, KOKORO_FULL_ID], wanted)
    return first_usable(TTS_MODELS, ids) or TTS_MODELS[ids[0]]


def sweeper():
    while True:
        time.sleep(30)
        for m in [*STT_MODELS.values(), *TTS_MODELS.values()]:
            m.sweep()


def decode_audio(data):
    """Any audio ffmpeg can read -> 16 kHz mono float32."""
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-f", "f32le", "-ac", "1", "-ar", "16000", "pipe:1"],
        input=data,
        capture_output=True,
        timeout=120,
    )
    if proc.returncode != 0:
        raise BadRequest("Could not decode the audio: " + proc.stderr.decode(errors="replace").strip()[-300:])
    return np.frombuffer(proc.stdout, dtype=np.float32)


def transcribe(audio, wanted=None):
    """The text, and which model produced it (None for audio too short to say anything).

    A model that turns out to be unusable on this box (it failed its self-check, or the speech
    container hasn't got it) is skipped for the next one, so one bad download doesn't take
    dictation down with it."""
    samples = decode_audio(audio)
    if samples.size < 1600:
        return "", None
    ids = order(STT_MODELS, [WHISPER_ID, STT_ID], [STT_ID, WHISPER_ID], wanted)
    problems = []
    for model_id in ids:
        model = STT_MODELS[model_id]
        if not present(model_id):
            continue
        try:
            return model.use(lambda recognizer: decode(recognizer, samples, model_id)), model_id
        except NotReady as e:
            problems.append(str(e))
        except Exception as e:  # noqa: BLE001
            # Even the cpu failed: say so in one line and try the next model.
            log(f"{model_id} could not transcribe: {e!r}")
            problems.append(f"{model_id} could not transcribe: {one_line(e)}")
    raise NotReady(problems[0] if problems else "No speech-to-text model is downloaded. Download one in Settings → Voice.")


def to_wav(samples, rate):
    pcm = (np.clip(np.asarray(samples, dtype=np.float32), -1, 1) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


FORMATS = {"wav": "audio/wav", "mp3": "audio/mpeg", "opus": "audio/ogg", "flac": "audio/flac", "aac": "audio/aac"}


def transcode(wav, fmt):
    if fmt == "wav":
        return wav
    codec = {"mp3": ["-f", "mp3"], "opus": ["-c:a", "libopus", "-f", "ogg"], "flac": ["-f", "flac"], "aac": ["-f", "adts"]}[fmt]
    proc = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0", *codec, "pipe:1"], input=wav, capture_output=True, timeout=120)
    if proc.returncode != 0:
        raise BadRequest(f"Could not encode {fmt}")
    return proc.stdout


def speak(body):
    text = str(body.get("input") or "").strip()
    if not text:
        raise BadRequest("input is required")
    if len(text) > MAX_TEXT:
        raise BadRequest(f"input is longer than {MAX_TEXT} characters")
    voice = str(body.get("voice") or DEFAULT_VOICE)
    if voice not in KOKORO_SPEAKERS:
        voice = DEFAULT_VOICE
    try:
        speed = min(2.0, max(0.5, float(body.get("speed") or 1.0)))
    except (TypeError, ValueError):
        speed = 1.0
    fmt = str(body.get("response_format") or "wav")
    if fmt not in FORMATS:
        raise BadRequest(f"response_format must be one of {', '.join(FORMATS)}")
    accent = "gb" if voice.startswith("b") else "us"
    sid = KOKORO_SPEAKERS.index(voice)
    ids = order(TTS_MODELS, [KOKORO_FULL_ID, TTS_ID], [TTS_ID, KOKORO_FULL_ID], body.get("model"))
    problems = []
    for model_id in ids:
        if not present(model_id):
            continue
        try:
            # A voice that failed its self-check is skipped for the next one, so one bad download
            # doesn't leave replies silent.
            audio = TTS_MODELS[model_id].use(lambda get: get(accent).generate(text, sid=sid, speed=speed))
        except NotReady as e:
            problems.append(str(e))
            continue
        except Exception as e:  # noqa: BLE001
            log(f"{model_id} could not speak: {e!r}")
            problems.append(f"{model_id} could not speak: {one_line(e)}")
            continue
        return transcode(to_wav(audio.samples, audio.sample_rate), fmt), FORMATS[fmt]
    raise NotReady(problems[0] if problems else "No voice is downloaded. Download one in Settings → Voice.")


def models():
    stt_now, tts_now = stt_model(), tts_model()
    rows = []
    for kind, group, now in (("stt", STT_MODELS, stt_now), ("tts", TTS_MODELS, tts_now)):
        for mid, m in group.items():
            rows.append(
                {
                    "id": mid,
                    "kind": kind,
                    "state": "loaded" if m.loaded else ("ready" if present(mid) else "absent"),
                    "active": m is now and present(mid) and not m.error,
                    "error": m.error,
                    "selftest": m.selftest,
                    "provider": m.provider,
                }
            )
    return {"data": rows, "provider": PROVIDER, "gpu": GPU}


def voice_label(v):
    accent = {"a": "American", "b": "British"}[v[0]]
    gender = {"f": "female", "m": "male"}[v[1]]
    return f"{v[3:].capitalize()} ({accent}, {gender})"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "clank-speech"

    def log_message(self, fmt, *args):
        pass

    def reply(self, status, body, content_type="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(data)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, message):
        self.reply(status, {"error": {"message": message}})

    def body(self, limit):
        length = int(self.headers.get("content-length") or 0)
        if length > limit:
            raise BadRequest("Request too large")
        return self.rfile.read(length) if length else b""

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            return self.reply(200, {"ok": True, "provider": PROVIDER, "gpu": GPU})
        if path == "/v1/models":
            return self.reply(200, models())
        if path == "/v1/voices":
            return self.reply(200, {"default": DEFAULT_VOICE, "voices": [{"id": v, "name": voice_label(v)} for v in KOKORO_SPEAKERS]})
        self.error(404, "not found")

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            if path == "/v1/audio/transcriptions":
                raw = self.body(MAX_AUDIO)
                ctype = self.headers.get("content-type", "")
                if ctype.startswith("multipart/form-data"):
                    msg = BytesParser(policy=HTTP).parsebytes(b"content-type: " + ctype.encode() + b"\r\n\r\n" + raw)
                    files = [p for p in msg.iter_parts() if p.get_param("name", header="content-disposition") == "file"]
                    if not files:
                        raise BadRequest("multipart body has no `file` field")
                    raw = files[0].get_payload(decode=True) or b""
                if not raw:
                    raise BadRequest("no audio")
                started = time.time()
                query = dict(p.split("=", 1) for p in (self.path.split("?", 1)[1].split("&") if "?" in self.path else []) if "=" in p)
                text, used = transcribe(raw, query.get("model"))
                log(f"transcribed {len(raw)} bytes in {time.time() - started:.1f}s with {used or 'nothing'}")
                return self.reply(200, {"text": text, "model": used, "provider": PROVIDER})
            if path == "/v1/audio/speech":
                try:
                    body = json.loads(self.body(64 * 1024) or b"{}")
                except json.JSONDecodeError:
                    raise BadRequest("body is not JSON")
                started = time.time()
                audio, ctype = speak(body)
                log(f"spoke {len(str(body.get('input')))} chars in {time.time() - started:.1f}s")
                return self.reply(200, audio, ctype)
            self.error(404, "not found")
        except BadRequest as e:
            self.error(400, str(e))
        except NotReady as e:
            self.error(409, str(e))
        except Exception as e:  # noqa: BLE001
            log(f"{path} failed: {e!r}")
            self.error(500, re.sub(r"\s+", " ", str(e))[:300] or "speech service error")


def main():
    threading.Thread(target=sweeper, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    log(f"clank speech on :{PORT}, models in {MODELS}, idle unload after {IDLE / 60:g} min, {PROVIDER}{f' ({GPU})' if GPU else ''}")
    server.serve_forever()


if __name__ == "__main__":
    main()
