import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';

import { Button, Input } from '@/shared/ui';
import { browseFilesystemFolders } from '@/modules/project-creation-wizard/utils/workspaceApi';
import { getSuggestionRootPath } from '@/modules/project-creation-wizard/utils/pathUtils';
import type { FolderSuggestion } from '@/shared/types';
import FolderBrowserModal from '@/modules/project-creation-wizard/FolderBrowserModal';

type WorkspacePathFieldProps = {
  inputId?: string;
  value: string;
  disabled?: boolean;
  onChange: (path: string) => void;
  onAdvanceToConfirm: () => void;
};

/** Rendered by StepConfiguration and personal-agent/WorkspaceDirectory to enter a workspace path with folder autocompletion and a browse button. */
export default function WorkspacePathField({
  inputId,
  value,
  disabled = false,
  onChange,
  onAdvanceToConfirm,
}: WorkspacePathFieldProps) {
  const { t } = useTranslation();
  // Autocomplete directory entries returned for the user's current path prefix.
  const [pathSuggestions, setPathSuggestions] = useState<FolderSuggestion[]>([]);
  // Tracks the latest manually typed value so suggestions only display while typing and close on selection/blur.
  const [typedPath, setTypedPath] = useState<string | null>(null);
  // Controls whether the modal filesystem browser is currently open.
  const [showFolderBrowser, setShowFolderBrowser] = useState(false);

  useEffect(() => {
    if (disabled || typedPath !== value || value.trim().length <= 2) {
      return;
    }

    // Debounce path lookup to avoid firing a request for every keystroke.
    let active = true;
    const timerId = window.setTimeout(async () => {
      try {
        const directoryPath = getSuggestionRootPath(value);
        const result = await browseFilesystemFolders(directoryPath);
        if (!active) return;
        const normalizedInput = value.toLowerCase();

        const matchingSuggestions = result.suggestions
          .filter((suggestion) => {
            const normalizedSuggestion = suggestion.path.toLowerCase();
            return (
              normalizedSuggestion.startsWith(normalizedInput) &&
              normalizedSuggestion !== normalizedInput
            );
          })
          .slice(0, 5);

        setPathSuggestions(matchingSuggestions);
      } catch (error) {
        console.error('Failed to load path suggestions:', error);
      }
    }, 200);

    return () => {
      active = false;
      window.clearTimeout(timerId);
    };
  }, [disabled, typedPath, value]);

  const handleSuggestionSelect = useCallback(
    (suggestion: FolderSuggestion) => {
      onChange(suggestion.path);
      setTypedPath(null);
    },
    [onChange],
  );

  const handleFolderSelected = useCallback(
    (selectedPath: string, advanceToConfirm: boolean) => {
      onChange(selectedPath);
      setShowFolderBrowser(false);
      if (advanceToConfirm) {
        onAdvanceToConfirm();
      }
    },
    [onAdvanceToConfirm, onChange],
  );

  return (
    <>
      <div className="relative flex gap-2">
        <div
          className="relative flex-1"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setTypedPath(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && typedPath !== null) {
              event.preventDefault();
              event.stopPropagation();
              setTypedPath(null);
            }
          }}
        >
          <Input
            id={inputId}
            type="text"
            value={value}
            onChange={(event) => {
              setPathSuggestions([]);
              setTypedPath(event.target.value);
              onChange(event.target.value);
            }}
            placeholder="/path/to/project/workspace"
            className="w-full"
            disabled={disabled}
          />

          {!disabled && typedPath === value && pathSuggestions.length > 0 && (
            <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-700 dark:bg-gray-800">
              {pathSuggestions.map((suggestion) => (
                <button type="button"
                  key={suggestion.path}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => handleSuggestionSelect(suggestion)}
                  className="w-full px-4 py-2 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  <div className="font-medium text-gray-900 dark:text-white">{suggestion.name}</div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{suggestion.path}</div>
                </button>
              ))}
            </div>
          )}
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setTypedPath(null);
            setShowFolderBrowser(true);
          }}
          className="px-3"
          title={t('common:misc.browseFolders')}
          disabled={disabled}
        >
          <FolderOpen className="h-4 w-4" />
        </Button>
      </div>

      <FolderBrowserModal
        isOpen={showFolderBrowser}
        autoAdvanceOnSelect={false}
        onClose={() => setShowFolderBrowser(false)}
        onFolderSelected={handleFolderSelected}
      />
    </>
  );
}
