_:

let
  # Public aliases and capabilities from WebAI /model/info and /models.
  # Both clients use this catalog; embedding endpoints cannot run agents.
  catalog = builtins.fromJSON (builtins.readFile ./litellm-models.json);

  # Observed WebAI/LiteLLM per-million-token rates and prompt-cache lifetimes
  # for primary agent routes. Declaring both unlocks Pi 1.10's cacheWarming,
  # cache-miss notices, and usage-footer cache-savings estimates while
  # avoiding duplicate COST_ENTRY_TYPE records.
  routeMetadata = {
    "gemini-4-neon" = {
      cost = {
        input = 3.0;
        output = 15.0;
        cacheRead = 0.15;
        cacheWrite = 0.0;
      };
      promptCache = {
        short = 300;
      };
    };
    "gpt-6.2-sol" = {
      cost = {
        input = 2.0;
        output = 10.0;
        cacheRead = 0.1;
        cacheWrite = 2.5;
      };
      promptCache = {
        short = 300;
      };
    };
    "gpt-6.2-astra" = {
      promptCache = {
        short = 300;
      };
    };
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
      compat.supportsDeveloperRole = false;
      models = map (
        model:
        model
        // {
          cost = defaultCost;
        }
        // (routeMetadata.${model.id} or { })
      ) catalog.models;
    };
  };
}
