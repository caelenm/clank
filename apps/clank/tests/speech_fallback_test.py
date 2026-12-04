"""The speech service moves a model to the CPU when the GPU fails it, at load, in the self-check or
mid-request (onnxruntime's CudaCall / cuBLAS errors, most often when Ollama holds the GPU's
memory), and the request is still answered.

  python3 -m unittest apps/clank/tests/speech_fallback_test.py
"""
import importlib.util
import os
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
CUBLAS = (
    "/onnxruntime_src/onnxruntime/core/providers/cuda/cuda_call.cc:129 std::conditional_t<THRW, void, "
    "onnxruntime::common::Status> onnxruntime::CudaCall(ERRTYPE, const char*, const char*, SUCCTYPE, const char*, "
    "const char*, int) [with ERRTYPE = cublasStatus_t; bool THRW = true; SUCCTYPE = cublasStatus_t; "
    "std::conditional_t<THRW, void, Status> = void] CUBLAS failure 3: CUBLAS_STATUS_ALLOC_FAILED"
)


def load_server(models):
    # The fallback needs no numpy, and the CI runner's Python has none: stand one in.
    try:
        import numpy  # noqa: F401
    except ImportError:
        import types

        sys.modules["numpy"] = types.ModuleType("numpy")

    os.environ["CLANK_SPEECH_MODELS"] = models
    spec = importlib.util.spec_from_file_location("clank_speech_server", HERE.parent / "speech" / "server.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.log = lambda *a: None
    return mod


class Engine:
    """A stand-in model: on cuda it fails like onnxruntime does when cuBLAS can't allocate."""

    def __init__(self, provider, fail_on_cuda=True):
        self.provider = provider
        self.fail_on_cuda = fail_on_cuda

    def run(self):
        if self.provider == "cuda" and self.fail_on_cuda:
            raise RuntimeError(CUBLAS)
        return f"ok on {self.provider}"


class FallbackTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.s = load_server(self.dir)
        self.s.PROVIDER = "cuda"
        os.makedirs(os.path.join(self.dir, "m"))
        pathlib.Path(self.dir, "m", ".complete").touch()
        self.loads = []

    def lazy(self, check=None, fail_on_cuda=True):
        def load(path, provider):
            self.loads.append(provider)
            return Engine(provider, fail_on_cuda)

        return self.s.Lazy("m", load, check)

    def test_a_cublas_failure_mid_request_is_answered_on_the_cpu(self):
        m = self.lazy()
        self.assertEqual(m.provider, "cuda")
        self.assertEqual(m.use(lambda e: e.run()), "ok on cpu")
        self.assertEqual(self.loads, ["cuda", "cpu"])
        self.assertEqual(m.provider, "cpu")

    def test_after_an_idle_unload_it_stays_on_the_cpu(self):
        m = self.lazy()
        m.use(lambda e: e.run())
        m._value = None  # what sweep() does after IDLE
        self.assertEqual(m.use(lambda e: e.run()), "ok on cpu")
        self.assertEqual(self.loads, ["cuda", "cpu", "cpu"])

    def test_other_errors_are_not_retried(self):
        m = self.lazy(fail_on_cuda=False)

        def boom(_):
            raise ValueError("bad input")

        with self.assertRaises(ValueError):
            m.use(boom)
        self.assertEqual(m.provider, "cuda")
        self.assertEqual(self.loads, ["cuda"])

    def test_a_gpu_that_works_stays_on_the_gpu(self):
        m = self.lazy(fail_on_cuda=False)
        self.assertEqual(m.use(lambda e: e.run()), "ok on cuda")
        self.assertEqual(m.provider, "cuda")

    def test_a_self_check_that_crashes_on_cuda_moves_to_the_cpu(self):
        def check(engine, model_id):
            try:
                return None, engine.run()
            except Exception as e:  # noqa: BLE001
                return f"it could not transcribe ({self.s.one_line(e, 120)})", None

        m = self.lazy(check)
        self.assertEqual(m.use(lambda e: e.run()), "ok on cpu")
        self.assertEqual(m.provider, "cpu")
        self.assertIsNone(m.error)

    def test_the_stt_self_check_flags_a_decode_crash(self):
        clip = os.path.join(self.dir, "clip.wav")
        self.s.SELFTEST = clip
        pathlib.Path(clip).write_bytes(b"x")
        self.s.decode_audio = lambda data: [0.0]

        def crash(*a):
            raise RuntimeError(CUBLAS)

        self.s.decode = crash
        problem, heard = self.s.stt_self_check(object(), "m")
        self.assertIn("could not transcribe", problem)
        self.assertIsNone(heard)
        # A clip that can't be read still trusts the model.
        self.s.decode_audio = lambda data: (_ for _ in ()).throw(OSError("no ffmpeg"))
        self.assertEqual(self.s.stt_self_check(object(), "m"), (None, None))

    def test_errors_reach_the_ui_as_one_short_line(self):
        self.assertTrue(self.s.gpu_error(RuntimeError(CUBLAS)))
        self.assertFalse(self.s.gpu_error(ValueError("input is required")))
        line = self.s.one_line(RuntimeError(CUBLAS + "\n  at frame 1\n  at frame 2"))
        self.assertNotIn("\n", line)
        self.assertLessEqual(len(line), 200)


if __name__ == "__main__":
    sys.exit(unittest.main())
