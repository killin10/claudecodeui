import { useEffect, useMemo, useState } from 'react';

import { loadCapabilities } from '@/shared/hooks/useProviderCapabilities';
import { api } from '@/shared/api';
import type { LLMProvider, Project, SlashCommand } from '@/shared/types';

type ProviderSkill = {
  name: string;
  description?: string;
  command: string;
  scope: string;
  sourcePath?: string;
  pluginName?: string;
  pluginId?: string;
};

type ProviderSkillsResponse = {
  success?: boolean;
  data?: {
    skills?: ProviderSkill[];
    invocations?: Array<{ name: string; description: string; kind: 'skill' | 'command'; path?: string }>;
  };
};

type UseProjectSlashCommandsOptions = {
  // False while the consumer is not showing the list: the fetch is skipped
  // (and the previous list kept) until it becomes true again.
  enabled?: boolean;
  // Command names (such as `['/compact']`) that the calling host surface does
  // not support and wants hidden from the returned list.
  excludeCommands?: readonly string[];
};

type UseProjectSlashCommandsResult = {
  commands: SlashCommand[];
  isLoading: boolean;
  error: boolean;
};

const NO_COMMANDS: SlashCommand[] = [];

// Matches CommandMenu's visual group order so keyboard navigation moves
// monotonically through rendered groups instead of jumping between sections.
const COMMAND_MENU_NAMESPACE_ORDER = ['builtin', 'skill', 'project', 'user', 'other'] as const;

const resolveCommandNamespace = (command: SlashCommand): string => {
  if (command.namespace) {
    return command.namespace;
  }
  if (command.type === 'built-in' || command.type === 'native') {
    return 'builtin';
  }
  return command.type || 'other';
};

const getNamespaceSortRank = (command: SlashCommand): number => {
  const namespace = resolveCommandNamespace(command);
  const rank = COMMAND_MENU_NAMESPACE_ORDER.indexOf(
    namespace as (typeof COMMAND_MENU_NAMESPACE_ORDER)[number],
  );
  return rank >= 0 ? rank : COMMAND_MENU_NAMESPACE_ORDER.length;
};

const dedupeProviderSkills = (skills: ProviderSkill[]): ProviderSkill[] => {
  const seenCommands = new Set<string>();

  return skills.filter((skill) => {
    // Multiple physical Claude plugin folders can expose the same invocation.
    // The slash menu should show each executable command only once.
    const key = skill.command;
    if (seenCommands.has(key)) {
      return false;
    }

    seenCommands.add(key);
    return true;
  });
};

const mapSkillToSlashCommand = (skill: ProviderSkill): SlashCommand => ({
  name: skill.command,
  description: skill.description,
  namespace: 'skill',
  path: skill.sourcePath,
  type: 'skill',
  metadata: {
    type: skill.scope,
    scope: skill.scope,
    sourcePath: skill.sourcePath,
    pluginName: skill.pluginName,
    pluginId: skill.pluginId,
    skillName: skill.name,
  },
});

/**
 * Used by the chat module (composer `/` menu) and the quick-settings-panel
 * module (Commands tab) to load the slash commands — built-in, provider skills
 * and custom — available to a project. Both surfaces must offer the same list,
 * so the fetch and mapping live here; ordering and filtering stay with the
 * consumer. Returns the list in built-in → skills → custom order. A consumer
 * that only shows the list sometimes passes `enabled: false` meanwhile so
 * project switches do not cost a second round-trip; re-enabling refetches.
 */
export function useProjectSlashCommands(
  selectedProject: Project | null,
  provider: LLMProvider,
  { enabled = true, excludeCommands }: UseProjectSlashCommandsOptions = {},
): UseProjectSlashCommandsResult {
  // The fetched list, kept in state because it arrives asynchronously after
  // the project or provider changes and every consumer derives its view from it.
  const [catalog, setCatalog] = useState<{ provider: LLMProvider; commands: SlashCommand[] } | null>(null);
  // Distinguishes "no commands yet" from "no commands at all" so a list can
  // show a loading state instead of an empty one while the request is in flight.
  const [isLoading, setIsLoading] = useState(false);
  // Set when the request failed so a list can explain the emptiness; cleared
  // on the next successful fetch.
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let cancelled = false;

    const fetchCommands = async () => {
      if (!selectedProject) {
        setCatalog(null);
        setIsLoading(false);
        setError(false);
        return;
      }

      setIsLoading(true);
      setError(false);

      try {
        const workspacePath = selectedProject.fullPath || selectedProject.path || '';
        const capabilities = await loadCapabilities();
        const providerCapabilities = capabilities[provider];
        const usesNativeSlashCommands = providerCapabilities?.usesNativeSlashCommands === true;
        let data: { builtIn?: SlashCommand[]; custom?: SlashCommand[] } = {};
        if (!usesNativeSlashCommands) {
          const response = await api.commands.list(workspacePath || selectedProject.path);
          if (!response.ok) throw new Error('Failed to fetch commands');
          data = await response.json();
        }
        const skillsResponse = await api.providers.skills(provider, { workspacePath });
        if (usesNativeSlashCommands && !skillsResponse.ok) throw new Error('Failed to fetch native commands');
        const skillsData = skillsResponse.ok
          ? ((await skillsResponse.json()) as ProviderSkillsResponse)
          : null;
        const nativeCommands: SlashCommand[] | undefined = skillsData?.data?.invocations?.map((entry) => ({
          name: entry.name,
          description: entry.description,
          path: entry.path,
          type: entry.kind === 'skill' ? 'skill' : 'native',
          namespace: entry.kind === 'skill' ? 'skill' : 'builtin',
        }));
        // CloudCLI owns /clear for providers that can rotate a session's context.
        const providerCommands = nativeCommands?.filter(command => command.name !== '/clear' || !providerCapabilities?.supportsContextClearing);
        const skillCommands = dedupeProviderSkills(skillsData?.data?.skills || [])
          .map(mapSkillToSlashCommand);
        // Fall back to filesystem-discovered skills whenever a provider's native
        // invocation probe returned nothing or omitted skill entries (for example
        // when Pi's `get_commands` RPC probe times out while still exposing /compact).
        const resolvedProviderCommands: SlashCommand[] = (() => {
          if (!providerCommands || providerCommands.length === 0) {
            return skillCommands;
          }
          if (providerCommands.some((command) => command.type === 'skill') || skillCommands.length === 0) {
            return providerCommands;
          }
          const existingNames = new Set(providerCommands.map((command) => command.name));
          return [
            ...providerCommands,
            ...skillCommands.filter((skill) => !existingNames.has(skill.name)),
          ];
        })();
        const appCommands: SlashCommand[] = providerCapabilities?.supportsSideQuestions ? [{
          name: '/btw', description: 'Ask a side question without interrupting the current task',
          namespace: 'builtin', type: 'built-in', metadata: { type: 'builtin', inputOnly: true },
        }] : [];
        if (usesNativeSlashCommands && providerCapabilities?.supportsContextClearing) {
          appCommands.push({ name: '/clear', description: 'Start a fresh context and keep the chat history',
            namespace: 'builtin', type: 'built-in', metadata: { type: 'builtin' } });
        }
        const allCommands: SlashCommand[] = [
          ...appCommands,
          ...((data.builtIn || []) as SlashCommand[]).filter((command) => !providerCommands?.some((entry) => entry.name === command.name)).map((command) => ({
            ...command,
            type: 'built-in',
          })),
          ...resolvedProviderCommands,
          ...((usesNativeSlashCommands || providerCommands !== undefined ? [] : data.custom || []) as SlashCommand[]).map((command) => ({
            ...command,
            type: 'custom',
          })),
        ];

        if (!cancelled) {
          // CloudCLI intercepts /btw before provider commands. Show that same precedence in both lists
          // and stably align command order with CommandMenu's visual namespace groups.
          const orderedCommands = allCommands
            .filter((command) => command.name !== '/btw' || appCommands.includes(command))
            .sort((left, right) => getNamespaceSortRank(left) - getNamespaceSortRank(right));
          setCatalog({ provider, commands: orderedCommands });
          setIsLoading(false);
        }
      } catch (fetchError) {
        console.error('Error fetching slash commands:', fetchError);
        if (!cancelled) {
          setCatalog(null);
          setError(true);
          setIsLoading(false);
        }
      }
    };

    fetchCommands();
    return () => {
      cancelled = true;
    };
  }, [enabled, selectedProject, provider]);

  const excludeCommandsKey = excludeCommands?.length ? excludeCommands.join('\0') : '';
  const commands = useMemo(() => {
    const baseCommands = catalog?.provider === provider ? catalog.commands : NO_COMMANDS;
    if (!excludeCommandsKey || baseCommands.length === 0) {
      return baseCommands;
    }
    const excluded = new Set(excludeCommandsKey.split('\0'));
    return baseCommands.filter((command) => !excluded.has(command.name));
  }, [catalog, excludeCommandsKey, provider]);

  return { commands, isLoading, error };
}
