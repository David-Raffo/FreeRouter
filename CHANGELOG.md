# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- English README, with the Spanish version moved to `README.es.md`.
- Continuous integration, contribution guide, security policy and issue templates.
- Kilo Gateway, Runcrate and Gonka Broker providers.
- On startup, stored keys, models and health of providers no longer in the catalogue are deleted.
- Parallel backup request to a provider without a daily cap when the first candidate is slow to start.
- Daily cap on automatic requests (probes and key revalidations) per provider, shown in the dashboard.
- Minimal reasoning: models are asked not to reason, or to reason little, learning per model which setting it accepts. It can be turned off from the requests tab and never overrides a client's own setting.

### Changed

- Provider catalogue reviewed on 2026-12-04: Groq, Google, NVIDIA, SambaNova, SiliconFlow, LLM7, Requesty, OpenRouter, ModelScope, OrcaRouter and TokenRouter notes and limits updated.
- Google AI Studio excludes Pro models, which no longer have a free tier.
- Z.AI only routes GLM-4.7-Flash, GLM-4.5-Flash and GLM-4.6V-Flash; other Flash models are billed.
- OVHcloud is connected without a key, since keyed requests are billed.
- The score multiplies by the square of each model's success rate, so models that fail intermittently lose first place.
- Unmeasured models inherit the median speed of their provider instead of a neutral value.
- Speed measurements lose half their weight every 24 hours; exploration also retries models with stale measurements and skips models that just failed.
- TTFT is predicted per request from the prompt size, using a learned prefill time per thousand input tokens.
- Each attempt has a first-token deadline (4× usual TTFT, 8–25 s) instead of waiting up to 2 minutes.
- Quota is rechecked before every attempt, and a provider with a network error or two server errors is skipped for the rest of the request.
- Probes generate 120 tokens with a 15 s first-token deadline, and unmeasured models are probed first, by quality.

### Removed

- Cerebras, Ollama Cloud, OpenCode Zen, Mistral, Scaleway, Alibaba DashScope, Hugging Face and Novita, which no longer offer renewing free usage.

### Fixed

- Models used with short answers stayed unmeasured for hours or days because a recent success postponed their probe.
- A probe that got a 429 was retried every minute without a penalty, burning daily quota.
- The key preview reported at most 4 matching models.
- The per-minute token quota reserved the client's maximum completion, so a fast model with quota left was skipped for a slower one. It now reserves each model's typical completion and follows the remaining tokens reported by the provider.
- Refreshing a provider's models forgot which ones do not support streaming.
- Flaky gateway tests caused by random exploration and fixed waits for asynchronous key revalidation.

## [0.1.0] - 2026-09-24

### Added

- OpenAI-compatible `/v1/chat/completions` and `/v1/responses` endpoints with automatic model selection.
- 24 free inference providers defined as data in `server/catalog/providers.json`.
- Quality and speed scoring with `rapido`, `balanceado` and `calidad` profiles.
- Preventive quota tracking, growing 429 penalties and automatic failover.
- Dashboard for model status, request history, provider credentials and API keys.
- AES-256-GCM encryption of provider keys and mandatory dashboard password.
- Docker Compose deployment with `https` (Caddy) and `tunnel` (Cloudflare) profiles.

[Unreleased]: https://github.com/David-Raffo/FreeRouter/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/David-Raffo/FreeRouter/releases/tag/v0.1.0
