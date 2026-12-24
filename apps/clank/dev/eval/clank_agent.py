"""Harbor agent for the eval gate: OpenCode V2 from a Clank build, reached only through meter.mjs.

run.mjs starts this and sets the CLANK_EVAL_* variables. They stay out of the job config because the
meter's address holds its access token.
"""

import json
import os
import shlex
import uuid
from pathlib import Path
from typing import Any, override

from harbor.agents.installed.opencode_v2 import OpenCodeV2, OpenCodeV2Options
from harbor.environments.base import BaseEnvironment

_BINARY = "/usr/local/lib/clank-eval/opencode"
_TRIM = "/usr/local/lib/clank-eval/context.json"


class ClankOptions(OpenCodeV2Options):
    arm: str


class ClankAgent(OpenCodeV2):
    options_model = ClankOptions
    options: ClankOptions

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._attempt = uuid.uuid4().hex

    @staticmethod
    @override
    def name() -> str:
        return "clank"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        # compare.mjs matches this to the meter's log. Both builds get the same path in the container.
        (self.logs_dir / "clank-eval.json").write_text(
            json.dumps({"attempt": self._attempt, "arm": self.options.arm}), encoding="utf-8"
        )
        # `run` pipes through stdbuf. Nothing else is added: the task's own tools are part of the task.
        await self.ensure_system_dependencies(environment, ("coreutils",))
        await self.exec_as_root(environment, command="mkdir -p /usr/local/lib/clank-eval")
        binary = Path(os.environ["CLANK_EVAL_BINARIES"]) / self.options.arm
        await environment.upload_file(binary, _BINARY)
        settings = self.logs_dir / "context.json"
        settings.write_text(os.environ["CLANK_EVAL_TRIM"], encoding="utf-8")
        await environment.upload_file(settings, _TRIM)
        await self.exec_as_root(
            environment, command=f"chmod 0755 {_BINARY} && chmod 0644 {_TRIM}"
        )

    @override
    def _discover_binary_command(self) -> str:
        return f"printf '%s\\n' {shlex.quote(_BINARY)}"

    @override
    def _runtime_env(self) -> dict[str, str]:
        # What the server image sets (../../Dockerfile), so the harness behaves as it does in Clank.
        return {
            **self._location_env(),
            "OPENCODE_CONTEXT_TRIM_FILE": _TRIM,
            "OPENCODE_MAX_IMAGES": "8",
            # server/entrypoint.sh
            "OPENCODE_FLAGS": "full_codemode,todo",
            "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_DISABLE_FREE_MODELS": "1",
            "OPENCODE_DISABLE_AUTOUPDATE": "1",
            "OPENCODE_CLIENT": "clank",
        }

    @override
    def _native_config(self) -> dict[str, Any]:
        provider, _, model = self.model_name.partition("/")
        return {
            "autoupdate": False,
            "providers": {
                provider: {
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {
                        "baseURL": f"{os.environ['CLANK_EVAL_METER']}/{self._attempt}/v1",
                        "apiKey": "unused",
                    },
                    "models": {model: json.loads(os.environ["CLANK_EVAL_MODEL"])},
                }
            },
        }
