import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import { useTranslation } from 'react-i18next';
import type { FormAnswer, FormInfo } from '@opencode/client';

import { usePermissionPanelDecision } from '@/modules/chat/hooks/usePermissionPanelDecision';
import type { PermissionPanelProps, Question } from '@/shared/types';
import { safeHttpUrl } from '@/shared/utils';

// Keep the prompt lightweight: no transcript widgets, remote images or raw HTML execution.
const QuestionBody = React.memo(function QuestionBody({ question }: { question: string }) {
  return (
    <div className="scrollbar-thin mx-4 max-h-[min(12rem,16dvh)] min-h-[1lh] space-y-1.5 overflow-y-auto text-[14px] leading-relaxed text-gray-900 [overflow-wrap:anywhere] dark:text-gray-100 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-[0.9em] [&_ol]:list-decimal [&_ol]:pl-6 [&_pre]:whitespace-pre-wrap [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown
        remarkPlugins={[remarkBreaks]}
        disallowedElements={['img']}
        components={{
          a: ({ href, children }) => {
            const url = safeHttpUrl(href);
            return url ? (
              <a href={url} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline dark:text-blue-400">
                {children}
              </a>
            ) : <>{children}</>;
          },
        }}
      >
        {question}
      </ReactMarkdown>
    </div>
  );
});

type PanelQuestion = Omit<Question, 'options'> & {
  options: (Question['options'][number] & { nativeValue?: string })[];
  defaults?: string[];
};

// Use native values for identity: labels can repeat, contain commas, or equal a typed answer.
function formQuestions(form: FormInfo): PanelQuestion[] {
  return form.fields.map((field) => {
    if (field.type !== 'string' && field.type !== 'multiselect') throw new Error('Expected a choice field');
    const defaults = field.default === undefined ? [] : [field.default].flat();
    const options = field.options ?? [];
    // Custom defaults are also selectable, including multi-value defaults.
    const extra = defaults.filter((value) => !options.some((option) => option.value === value));
    return {
      question: field.description || field.title || field.key,
      header: field.title || form.title,
      options: [...options, ...extra.map((value) => ({ label: value, value }))].map((option) => ({
        ...option, nativeValue: option.value,
      })),
      multiSelect: field.type === 'multiselect',
      custom: field.custom,
      defaults,
    };
  });
}

/** Stable fallback so the memoized handlers below are not invalidated on every
 *  render by a fresh `[]` literal when a request carries no questions. */
const NO_QUESTIONS: Question[] = [];

/**
 * Whether a request wants its answers as one list of picked labels per
 * question (OpenCode's question tool) instead of Claude's answer strings keyed
 * by question text. Such a request is also dismissed rather than skipped.
 */
const wantsLabelLists = (context: unknown): boolean =>
  Boolean(context && typeof context === 'object'
    && (context as Record<string, unknown>).answerFormat === 'label-lists');

/**
 * Registered by chat's PermissionRequestsBanner as the permission panel for
 * AskUserQuestion requests, so the user answers the model's questions inline.
 */
export const AskUserQuestionPanel: React.FC<PermissionPanelProps> = ({
  request,
  agentLabel,
  onDecision,
}) => {
  const { t } = useTranslation();
  const { pending, decide, validationError } = usePermissionPanelDecision({ request, onDecision });
  const input = request.input as { questions?: Question[]; form?: FormInfo } | undefined;
  const form = input?.form;
  const questions: PanelQuestion[] = useMemo(() => form ? formQuestions(form) : input?.questions ?? NO_QUESTIONS, [form, input?.questions]);
  const answersAsLabelLists = wantsLabelLists(request.context);

  const [currentStep, setCurrentStep] = useState(0);
  // Keep picks by question across steps and initialize typed forms from their native defaults.
  const [selections, setSelections] = useState(() => new Map(questions.map((q, i) => [i, new Set(q.defaults)])));
  const [otherTexts, setOtherTexts] = useState<Map<number, string>>(() => new Map());
  const [otherActive, setOtherActive] = useState<Map<number, boolean>>(() => new Map());
  const [mounted, setMounted] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const otherInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => setMounted(true));
  }, []);

  // Focus the container for keyboard events when step changes
  useEffect(() => {
    if (!pending && !otherActive.get(currentStep)) {
      containerRef.current?.focus();
    }
  }, [currentStep, otherActive, pending]);

  useEffect(() => {
    if (!pending && otherActive.get(currentStep)) {
      otherInputRef.current?.focus();
    }
  }, [otherActive, currentStep, pending]);

  const toggleOption = useCallback((qIdx: number, value: string, multiSelect: boolean) => {
    if (!multiSelect) setOtherActive(prev => new Map(prev).set(qIdx, false));
    setSelections(prev => {
      const current = new Set(multiSelect ? prev.get(qIdx) : []);
      if (current.has(value)) current.delete(value);
      else current.add(value);
      return new Map(prev).set(qIdx, current);
    });
  }, []);

  const toggleOther = useCallback((qIdx: number, multiSelect: boolean) => {
    if (!multiSelect) setSelections(prev => new Map(prev).set(qIdx, new Set()));
    setOtherActive(prev => new Map(prev).set(qIdx, !prev.get(qIdx)));
  }, []);

  const setOtherText = useCallback((qIdx: number, text: string) => {
    setOtherTexts(prev => { const next = new Map(prev); next.set(qIdx, text); return next; });
  }, []);

  const buildAnswers = useCallback(() => {
    const answers: Record<string, string> = {};
    questions.forEach((q, idx) => {
      const selected = Array.from(selections.get(idx) || []);
      const isOther = otherActive.get(idx) || false;
      const otherText = (otherTexts.get(idx) || '').trim();
      if (isOther && otherText) selected.push(otherText);
      if (selected.length > 0) answers[q.question] = selected.join(', ');
    });
    return answers;
  }, [questions, selections, otherActive, otherTexts]);

  // V2 submits the typed answer directly. Legacy OpenCode still expects ordered label lists.
  const buildLists = useCallback(() => questions.map((q, idx) => {
    const selected = selections.get(idx);
    const values = q.options.map((option) => option.nativeValue ?? option.label).filter((value) => selected?.has(value));
    const otherText = otherTexts.get(idx) ?? '';
    if (q.custom !== false && otherActive.get(idx) && otherText.trim()) values.push(form ? otherText : otherText.trim());
    return values;
  }), [questions, selections, otherActive, otherTexts, form]);

  const handleSubmit = useCallback(() => {
    if (form) {
      const answer: FormAnswer = {};
      buildLists().forEach((values, index) => {
        const field = form.fields[index];
        if (field.type === 'multiselect' && (values.length || field.default !== undefined)) answer[field.key] = values;
        else if (values.length) answer[field.key] = values[0];
      });
      decide({ allow: true, updatedInput: { answer } });
    } else if (answersAsLabelLists) {
      decide({ allow: true, updatedInput: { answers: buildLists() } });
    } else {
      decide({ allow: true, updatedInput: { ...input, answers: buildAnswers() } });
    }
  }, [decide, input, form, buildAnswers, buildLists, answersAsLabelLists]);

  // Claude carries on without answers; OpenCode dismisses the form.
  const dismissible = Boolean(form || answersAsLabelLists);
  const handleSkip = useCallback(() => {
    decide(dismissible ? { allow: false } : { allow: true, updatedInput: { ...input, answers: {} } });
  }, [decide, input, dismissible]);

  const selected = selections.get(currentStep) ?? new Set<string>();
  const isOtherOn = otherActive.get(currentStep) || false;
  const hasCurrentSelection = selected.size > 0 || (isOtherOn && Boolean(otherTexts.get(currentStep)?.trim()));
  const currentField = form?.fields[currentStep];
  const missingRequired = Boolean(currentField && 'required' in currentField && currentField.required && !hasCurrentSelection);
  const canAdvance = !pending && !missingRequired;

  // Keyboard handler for number keys and navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // Don't capture keys when typing in the "Other" input
    if (pending || e.nativeEvent.isComposing || e.target instanceof HTMLInputElement) return;

    const q = questions[currentStep];
    if (!q) return;
    const multi = q.multiSelect || false;
    const optCount = q.options.length;

    // Number keys 1-9 for options
    const num = parseInt(e.key);
    if (!isNaN(num) && num >= 1 && num <= optCount) {
      e.preventDefault();
      toggleOption(currentStep, q.options[num - 1].nativeValue ?? q.options[num - 1].label, multi);
      return;
    }

    // 0 for "Other"
    if (e.key === '0' && q.custom !== false) {
      e.preventDefault();
      toggleOther(currentStep, multi);
      return;
    }

    // Enter to advance / submit
    if (e.key === 'Enter') {
      if (e.target instanceof HTMLAnchorElement) return;
      e.preventDefault();
      if (!canAdvance) return;
      const isLast = currentStep === questions.length - 1;
      if (isLast) handleSubmit();
      else setCurrentStep(s => s + 1);
      return;
    }

    // Escape to skip
    if (e.key === 'Escape') {
      e.preventDefault();
      handleSkip();
      return;
    }
  }, [canAdvance, pending, currentStep, questions, toggleOption, toggleOther, handleSubmit, handleSkip]);

  if (questions.length === 0) return null;

  const total = questions.length;
  const isSingle = total === 1;
  const q = questions[currentStep];
  const multi = q.multiSelect || false;
  const externalUrl = safeHttpUrl(q.externalUrl);
  const isLast = currentStep === total - 1;
  const isFirst = currentStep === 0;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      aria-busy={pending}
      onKeyDown={handleKeyDown}
      className={`max-h-[inherit] w-full outline-none transition-all duration-500 ease-out ${
        mounted ? 'translate-y-0 opacity-100' : 'translate-y-3 opacity-0'
      }`}
    >
      {/* Share the banner's height budget between scrollable prompt and options, reserving the footer. */}
      <div className="relative flex max-h-[inherit] flex-col overflow-y-auto rounded-2xl border border-gray-200/80 bg-white shadow-lg dark:border-gray-700/50 dark:bg-gray-800/90 dark:shadow-2xl">
        {/* Accent line */}
        <div className="absolute left-0 right-0 top-0 h-[2px] bg-gradient-to-r from-blue-500 via-cyan-400 to-teal-400" />

        {/* Header + Question — compact */}
        <div className="px-4 pt-3.5">
          <div className="mb-1.5 flex items-center gap-2.5">
            {/* Question icon */}
            <div className="relative flex-shrink-0">
              <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500/10 to-cyan-500/10 dark:from-blue-400/15 dark:to-cyan-400/15">
                <svg className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827m0 3h.01" />
                </svg>
              </div>
              <div className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-cyan-400 dark:bg-cyan-500" />
            </div>

            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="text-[10px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">
                {t('chat:agentPrompts.needsInput', {
                  agent: agentLabel || 'Claude',
                  defaultValue: '{{agent}} needs your input',
                })}
              </span>
              {q.header && (
                <span className="inline-flex items-center rounded border border-blue-100 bg-blue-50 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wider text-blue-600 dark:border-blue-800/50 dark:bg-blue-900/30 dark:text-blue-400">
                  {q.header}
                </span>
              )}
            </div>

            {/* Step counter */}
            {!isSingle && (
              <span className="flex-shrink-0 text-[10px] tabular-nums text-gray-400 dark:text-gray-500">
                {currentStep + 1}/{total}
              </span>
            )}
          </div>

          {/* Progress dots (multi-question) */}
          {!isSingle && (
            <div className="mb-2 flex items-center gap-1">
              {questions.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  disabled={pending}
                  onClick={() => setCurrentStep(i)}
                  className={`h-[3px] rounded-full transition-all duration-300 ${
                    i === currentStep
                      ? 'w-5 bg-blue-500 dark:bg-blue-400'
                      : i < currentStep
                        ? 'w-2.5 bg-blue-300 dark:bg-blue-600'
                        : 'w-2.5 bg-gray-200 dark:bg-gray-700'
                  }`}
                />
              ))}
            </div>
          )}
        </div>

        <QuestionBody key={currentStep} question={q.question} />
        <div className="px-4 pb-2">
          {validationError && <p role="alert" className="mt-2 text-sm text-destructive">{validationError}</p>}
          {externalUrl && (
            <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="block break-all text-sm text-blue-600 underline dark:text-blue-400">
              {externalUrl}
            </a>
          )}
          {multi && (
            <span className="text-[10px] text-gray-400 dark:text-gray-500">{t('chat:agentPrompts.selectMany')}</span>
          )}
        </div>

        {/* Options — tight spacing */}
        <div className="scrollbar-thin max-h-48 min-h-12 overflow-y-auto px-4 pb-2" role={multi ? 'group' : 'radiogroup'} aria-label={q.question}>
          <div className="space-y-1">
            {q.options.map((opt, optIdx) => {
              const value = opt.nativeValue ?? opt.label;
              const isSelected = selected.has(value);
              return (
                <button
                  key={value}
                  aria-pressed={isSelected}
                  disabled={pending}
                  type="button"
                  onClick={() => toggleOption(currentStep, value, multi)}
                  className={`group flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-all duration-150 ${
                    isSelected
                      ? 'border-blue-300 bg-blue-50/80 ring-1 ring-blue-200/50 dark:border-blue-600 dark:bg-blue-900/25 dark:ring-blue-700/30'
                      : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50/60 dark:border-gray-700/60 dark:hover:border-gray-600 dark:hover:bg-gray-700/40'
                  }`}
                >
                  {/* Keyboard hint */}
                  <kbd className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded font-mono text-[10px] transition-all duration-150 ${
                    isSelected
                      ? 'bg-blue-500 font-semibold text-white dark:bg-blue-500'
                      : 'border border-gray-200 bg-gray-100 text-gray-400 group-hover:border-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-500 dark:group-hover:border-gray-600'
                  }`}>
                    {optIdx + 1}
                  </kbd>

                  <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <span className={`block text-[13px] leading-tight transition-colors duration-150 ${
                      isSelected
                        ? 'font-medium text-gray-900 dark:text-gray-100'
                        : 'text-gray-700 dark:text-gray-300'
                    }`}>
                      {opt.label}
                    </span>
                    {opt.description && (
                      <span className={`block text-[11px] leading-snug transition-colors duration-150 ${
                        isSelected
                          ? 'text-blue-800 dark:text-blue-200'
                          : 'text-gray-600 dark:text-gray-300'
                      }`}>
                        {opt.description}
                      </span>
                    )}
                  </span>

                  {/* Selection check */}
                  {isSelected && (
                    <svg className="h-4 w-4 flex-shrink-0 text-blue-500 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                    </svg>
                  )}
                </button>
              );
            })}

            {/* "Other" option, unless the question offers its options only */}
            {q.custom !== false && (
              <button
                type="button"
                disabled={pending}
                aria-pressed={isOtherOn}
                onClick={() => toggleOther(currentStep, multi)}
                className={`group flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-all duration-150 ${
                  isOtherOn
                    ? 'border-blue-300 bg-blue-50/80 ring-1 ring-blue-200/50 dark:border-blue-600 dark:bg-blue-900/25 dark:ring-blue-700/30'
                    : 'border-dashed border-gray-200 hover:border-gray-300 hover:bg-gray-50/60 dark:border-gray-700/60 dark:hover:border-gray-600 dark:hover:bg-gray-700/40'
                }`}
              >
                <kbd className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded font-mono text-[10px] transition-all duration-150 ${
                  isOtherOn
                    ? 'bg-blue-500 font-semibold text-white dark:bg-blue-500'
                    : 'border border-gray-200 bg-gray-100 text-gray-400 group-hover:border-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-500 dark:group-hover:border-gray-600'
                }`}>
                  0
                </kbd>
                <span className={`text-[13px] leading-tight transition-colors ${
                  isOtherOn
                    ? 'font-medium text-gray-900 dark:text-gray-100'
                    : 'text-gray-500 dark:text-gray-400'
                }`}>
                  {t('chat:agentPrompts.other')}
                </span>
                {isOtherOn && (
                  <svg className="ml-auto h-4 w-4 flex-shrink-0 text-blue-500 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                )}
              </button>
            )}

            {/* Other text input — inline */}
            {q.custom !== false && isOtherOn && (
              <div className="pl-[30px] pr-0.5">
                <div className="relative">
                  <input
                    ref={otherInputRef}
                    disabled={pending}
                    type="text"
                    value={otherTexts.get(currentStep) || ''}
                    onChange={(e) => setOtherText(currentStep, e.target.value)}
                    onKeyDown={(e) => {
                      if (canAdvance && !e.nativeEvent.isComposing && e.key === 'Enter') {
                        e.preventDefault();
                        if (isLast) handleSubmit();
                        else setCurrentStep(s => s + 1);
                      }
                      // Prevent container keydown from firing
                      e.stopPropagation();
                    }}
                    placeholder={t('chat:misc.typeAnswer')}
                    className="w-full rounded-lg border-0 bg-gray-50 px-3 py-1.5 text-[13px] text-gray-900 outline-none ring-1 ring-gray-200 transition-shadow duration-200 placeholder:text-gray-400 focus:ring-2 focus:ring-blue-400 dark:bg-gray-900/60 dark:text-gray-100 dark:ring-gray-700 dark:placeholder:text-gray-600 dark:focus:ring-blue-500"
                  />
                  <kbd className="absolute right-2 top-1/2 -translate-y-1/2 rounded border border-gray-200 bg-gray-100 px-1 py-0.5 font-mono text-[9px] text-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-600">
                    Enter
                  </kbd>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer — compact */}
        <div className="flex items-center justify-between gap-2 border-t border-gray-100 bg-gray-50/50 px-4 py-2 dark:border-gray-700/50 dark:bg-gray-800/50">
          <button
            type="button"
            disabled={pending}
            onClick={handleSkip}
            className="text-[11px] text-gray-400 transition-colors hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
          >
            {dismissible
              ? t('chat:agentPrompts.dismiss', { defaultValue: 'Dismiss' })
              : isSingle ? t('chat:misc.skipOne') : t('chat:misc.skipAll')}
            <span className="ml-1 text-[9px] text-gray-300 dark:text-gray-600">Esc</span>
          </button>

          <div className="flex items-center gap-1.5">
            {!isSingle && !isFirst && (
              <button
                type="button"
                disabled={pending}
                onClick={() => setCurrentStep(s => s - 1)}
                className="inline-flex items-center gap-0.5 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-gray-600 transition-all duration-150 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700/60"
              >
                <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                </svg>
                {t('common:navigation.back')}
              </button>
            )}

            {isLast ? (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={!canAdvance || (!form && !hasCurrentSelection && !Object.keys(buildAnswers()).length)}
                className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-blue-600 to-blue-500 px-3.5 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-all duration-200 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-30 disabled:shadow-none dark:from-blue-500 dark:to-blue-600"
              >
                {t('chat:opencodeForm.submit')}
                <span className="ml-0.5 font-mono text-[9px] opacity-70">Enter</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!canAdvance}
                onClick={() => setCurrentStep(s => s + 1)}
                className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-blue-600 to-blue-500 px-3.5 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-all duration-200 hover:shadow-md dark:from-blue-500 dark:to-blue-600"
              >
                {t('common:navigation.next')}
                <span className="ml-0.5 font-mono text-[9px] opacity-70">Enter</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
