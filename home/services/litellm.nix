_:

let
  # Public aliases and capabilities from WebAI /model/info and /models.
  # Both clients use this catalog; embedding endpoints cannot run agents.
  catalog = builtins.fromJSON (builtins.readFile ./litellm-models.json);

  # Prompt-cache lifetimes for primary agent routes. Per-million-token
  # Standard rates live directly in litellm-models.json. Declaring both
  # unlocks Pi 1.10's cacheWarming, cache-miss notices, and usage-footer
  # cache-savings estimates while avoiding duplicate COST_ENTRY_TYPE records.
  routeMetadata = {
    "gemini-4-carbon".promptCache.short = 300;
    "gemini-4-neon".promptCache.short = 300;
    "gemini-helium".promptCache.short = 300;
    "gpt-6.2-sol".promptCache.short = 300;
    "gpt-6.3-astra".promptCache.short = 300;
  };

  defaultCost = {
    input = 0;
    output = 0;
    cacheRead = 0;
    cacheWrite = 0;
  };
in
{
  services.piModels = {
    baseUrlSubstitutions."@@LITELLM_BASE_URL@@" = "/run/secrets/litellm_base_url";

    providers.litellm = {
      baseUrl = "@@LITELLM_BASE_URL@@";
      api = "openai-completions";
      apiKey = "!cat /run/secrets/litellm_api_key";
      compat = {
        supportsDeveloperRole = false;
        promptCacheKeyMode = "enabled";
        sendSessionAffinityHeaders = true;
      };
      models = map (
        model:
        {
          cost = defaultCost;
        }
        // model
        // (routeMetadata.${model.id} or { })
      ) catalog.models;
    };
  };
}
