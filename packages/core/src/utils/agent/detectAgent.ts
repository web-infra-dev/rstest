import { type AgentName, detectAgent as detectAgentFromStdEnv } from 'std-env';
import { ENV } from '../env';

type KnownAgentNames = AgentName;

interface KnownAgentDetails {
  name: KnownAgentNames;
}

type AgentResult =
  | {
      isAgent: true;
      agent: KnownAgentDetails;
    }
  | {
      isAgent: false;
      agent: undefined;
    };

export function determineAgent(): AgentResult {
  if (process.env[ENV.NO_AGENT] === '1') {
    return { isAgent: false, agent: undefined };
  }

  const agent = detectAgentFromStdEnv();
  if (agent.name) {
    return {
      isAgent: true,
      agent: { name: agent.name },
    };
  }

  // Fallback until std-env ships ANTIGRAVITY_AGENT detection (std-env#224).
  if (process.env.ANTIGRAVITY_AGENT) {
    return {
      isAgent: true,
      agent: { name: 'antigravity' },
    };
  }

  return { isAgent: false, agent: undefined };
}
