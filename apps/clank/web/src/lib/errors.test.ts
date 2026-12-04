import { expect, test } from "bun:test"
import { describeModelError, imageUnsupported } from "./errors-text"

test("OpenRouter's 'Provider returned error' shows the upstream reason and a hint", () => {
  const body = JSON.stringify({
    error: { message: "Provider returned error", code: 429, metadata: { raw: "nvidia/nemotron-3.5-super-vl:free is temporarily rate-limited upstream. Please retry shortly.", provider_name: "Nvidia" } },
  })
  const text = describeModelError({ type: "api", message: "Provider returned error", status: 429, response: { body } }, "nvidia/nemotron-3.5-super-vl:free")
  expect(text).toContain("Provider returned error (429, Nvidia)")
  expect(text).toContain("temporarily rate-limited upstream")
  expect(text).toContain("Free models are rate-limited")
})

test("raw holding JSON is unwrapped; plain bodies and missing bodies still read well", () => {
  const body = JSON.stringify({ error: { message: "Provider returned error", code: 400, metadata: { raw: JSON.stringify({ error: { message: "image input is not supported" } }) } } })
  expect(describeModelError({ message: "Provider returned error", response: { body } })).toStartWith("Provider returned error (400): image input is not supported")
  expect(describeModelError({ message: "Bad gateway", status: 502, response: { body: "upstream timed out" } })).toContain("upstream timed out")
  expect(describeModelError({ message: "Something broke" })).toBe("Something broke")
  expect(describeModelError(undefined)).toBe("The model call failed")
})

test("a chat template's 'No user query found' explains the context window, not a provider fault", () => {
  const message =
    "------------\nWhile executing CallExpression at line 100, column 24 in source:\n...lti_step_tool %}\n    {{- raise_exception('No user query found in messages.') }}\n...\nError: Jinja Exception: No user query found in messages."
  const text = describeModelError({ message, status: 500 }, "hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Q2_0")
  expect(text).toContain("context window")
  expect(text).toContain("OLLAMA_CONTEXT_LENGTH")
  expect(text).not.toContain("The provider had a problem")
})

test("an endpoint refusing images is recognised, whichever server says it", () => {
  const refusals = [
    { message: "model does not support images", status: 400 }, // Ollama
    { message: "Bad Request", status: 500, response: { body: JSON.stringify({ error: { message: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj" } }) } }, // llama.cpp
    { message: "Invalid content type. image_url is only supported by certain models.", status: 400 }, // OpenAI-compatible
    { message: "Bad Request", status: 400, response: { body: '{"object":"error","message":"qwen3 is not a multimodal model"}' } }, // vLLM
    { message: "Model does not support images. Please use a model that does.", status: 400 }, // LM Studio
    { message: "Provider returned error", response: { body: JSON.stringify({ error: { message: "Provider returned error", metadata: { raw: JSON.stringify({ error: { message: "image input is not supported" } }) } } }) } },
  ]
  for (const e of refusals) expect(imageUnsupported(e)).toBe(true)
  for (const e of [{ message: "rate limited", status: 429 }, { message: "context length exceeded" }, { message: "Image saved" }, undefined]) expect(imageUnsupported(e)).toBe(false)
  expect(describeModelError({ message: "model does not support images", status: 400 })).toContain("carries on without them")
})

test("OpenRouter's too-many-images refusal explains itself", () => {
  const text = describeModelError({ message: "No endpoints found that accept 34 input images in one request", status: 404 })
  expect(text).toContain("(404)")
  expect(text).toContain("keeps only the newest few")
})
