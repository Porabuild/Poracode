/**
 * Provider-neutral agent-setting key for the model-training contributor
 * opt-in. Providers that run work on a model-training program read this key;
 * it is a user decision, so the app-controls MCP surface may never set it.
 */
export const MODEL_TRAINING_AGENT_SETTING_KEY = "allowModelTraining";
