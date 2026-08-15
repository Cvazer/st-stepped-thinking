import {
    event_types,
    eventSource,
    saveSettingsDebounced,
} from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { power_user } from '../../../../power-user.js';
import { system_prompts } from '../../../../sysprompt.js';
import { onCheckboxInput, onTextareaInput, settings } from './settings.js';

/**
 * A single override slot. An absent descriptor is equivalent to a disabled one, that is, "inherit"
 *
 * @typedef {object} PromptOverride
 * @property {boolean} enabled - whether this level takes part in the resolution or not
 * @property {string} source - either 'text' or 'preset'
 * @property {string} preset_name - a live reference to a system prompt preset, used when source is 'preset'
 * @property {string} text - a verbatim prompt, used when source is 'text'
 */

/**
 * @typedef {object} OverrideChain
 * @property {string} setting_name - the name of the field holding a PromptOverride on each settings level
 * @property {string} preset_field - the field of a system prompt preset this chain reads
 * @property {string} label - the caption of the enabling checkbox
 * @property {string} hint - the title of the enabling checkbox
 */

/**
 * @type {OverrideChain}
 */
const syspromptChain = {
    setting_name: 'sysprompt_override',
    preset_field: 'content',
    label: 'Override the system prompt',
    hint: 'Replace the system prompt with the text below for thinking steps only. The character card system prompt is bypassed as well. Leave the text empty to send no system prompt at all',
};

/**
 * @type {OverrideChain}
 */
const postHistoryChain = {
    setting_name: 'post_history_override',
    preset_field: 'post_history',
    label: 'Override the post-history instructions',
    hint: 'Replace the post-history instructions with the text below for thinking steps only. The character card post-history instructions are bypassed as well. Leave the text empty to send no post-history instructions at all',
};

/**
 * @type {OverrideChain[]}
 */
const overrideChains = [syspromptChain, postHistoryChain];

/**
 * @type {Set<string>}
 */
const warnedMissingPresets = new Set();

/**
 * @type {boolean}
 */
let isThinkingStepGenerating = false;

/**
 * @return {PromptOverride}
 */
function defaultOverride() {
    return { 'enabled': false, 'source': 'text', 'preset_name': '', 'text': '' };
}

/**
 * The descriptors are produced by a factory, because defaultSettings() merges its sources shallowly,
 * so a shared literal would be handed out by reference to every loaded user profile
 *
 * @return {{is_step_isolation_enabled: boolean, sysprompt_override: PromptOverride, post_history_override: PromptOverride}}
 */
export function defaultOverrideSettings() {
    return {
        'is_step_isolation_enabled': true,
        'sysprompt_override': defaultOverride(),
        'post_history_override': defaultOverride(),
    };
}

// resolution

/**
 * @param {string} presetName
 * @return {void}
 */
function warnMissingPreset(presetName) {
    if (warnedMissingPresets.has(presetName)) {
        return;
    }
    warnedMissingPresets.add(presetName);

    console.warn('[Stepped Thinking] An override refers to a missing system prompt preset', presetName);
    toastr.warning(
        `The system prompt preset "${presetName}" was not found. Falling back to the next override level.`,
        'Stepped Thinking',
    );
}

/**
 * @return {void}
 */
export function clearMissingPresetWarnings() {
    warnedMissingPresets.clear();
}

/**
 * @param {OverrideChain} chain
 * @param {ThinkingPrompt} thinkingPrompt
 * @param {?CharacterThinkingSettings} characterSettings
 * @return {?string} the resolved prompt, or null if nothing is overridden on this chain
 */
function resolveOverride(chain, thinkingPrompt, characterSettings) {
    for (const level of [thinkingPrompt, characterSettings, settings]) {
        const override = level?.[chain.setting_name];
        if (!override?.enabled) {
            continue;
        }

        if (override.source !== 'preset') {
            return override.text ?? '';
        }

        const preset = system_prompts.find(candidate => candidate.name === override.preset_name);
        if (preset) {
            return preset[chain.preset_field] ?? '';
        }

        warnMissingPreset(override.preset_name);
    }

    return null;
}

// generation

/**
 * Swaps the system prompt and the post-history instructions for the duration of a single quiet generation.
 * The mutated object is the shared power_user settings, so the swap is undone as early as the prompt is assembled
 *
 * @param {ThinkingPrompt} thinkingPrompt
 * @param {?CharacterThinkingSettings} characterSettings
 * @return {(function(): void)} an idempotent restoration callback
 */
function applyPromptOverrides(thinkingPrompt, characterSettings) {
    const noRestoration = () => { };

    if (getContext().mainApi === 'openai') {
        return noRestoration;
    }

    const resolvedSysprompt = resolveOverride(syspromptChain, thinkingPrompt, characterSettings);
    const resolvedPostHistory = resolveOverride(postHistoryChain, thinkingPrompt, characterSettings);
    if (resolvedSysprompt === null && resolvedPostHistory === null) {
        return noRestoration;
    }

    const snapshot = {
        'enabled': power_user.sysprompt.enabled,
        'content': power_user.sysprompt.content,
        'post_history': power_user.sysprompt.post_history,
        'prefer_character_prompt': power_user.prefer_character_prompt,
        'prefer_character_jailbreak': power_user.prefer_character_jailbreak,
    };

    // Enabling the flag below reactivates both stored prompts and both character card prompts at once,
    // so a chain that resolved to nothing has to be suppressed explicitly to keep it out of thinking steps
    const isSuppressingUnresolvedChains = !snapshot.enabled;

    if (resolvedSysprompt !== null) {
        power_user.sysprompt.content = resolvedSysprompt;
        power_user.prefer_character_prompt = false;
    } else if (isSuppressingUnresolvedChains) {
        power_user.sysprompt.content = '';
        power_user.prefer_character_prompt = false;
    }

    if (resolvedPostHistory !== null) {
        power_user.sysprompt.post_history = resolvedPostHistory;
        power_user.prefer_character_jailbreak = false;
    } else if (isSuppressingUnresolvedChains) {
        power_user.sysprompt.post_history = '';
        power_user.prefer_character_jailbreak = false;
    }

    power_user.sysprompt.enabled = true;

    let isRestored = false;
    const restorePromptOverrides = () => {
        if (isRestored) {
            return;
        }
        isRestored = true;

        eventSource.removeListener(event_types.GENERATE_AFTER_COMBINE_PROMPTS, restorePromptOverrides);

        power_user.sysprompt.enabled = snapshot.enabled;
        power_user.sysprompt.content = snapshot.content;
        power_user.sysprompt.post_history = snapshot.post_history;
        power_user.prefer_character_prompt = snapshot.prefer_character_prompt;
        power_user.prefer_character_jailbreak = snapshot.prefer_character_jailbreak;

        saveSettingsDebounced();
    };

    eventSource.on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, restorePromptOverrides);

    return restorePromptOverrides;
}

/**
 * @param {ThinkingPrompt} thinkingPrompt
 * @param {?CharacterThinkingSettings} characterSettings
 * @param {function(): Promise<string>} generate
 * @return {Promise<string>}
 */
export async function withThinkingStepOverrides(thinkingPrompt, characterSettings, generate) {
    const restorePromptOverrides = applyPromptOverrides(thinkingPrompt, characterSettings);
    isThinkingStepGenerating = true;

    try {
        return await generate();
    } finally {
        isThinkingStepGenerating = false;
        restorePromptOverrides();
    }
}

/**
 * @return {boolean} whether the thoughts of the ongoing generation must be kept out of the prompt being assembled
 */
export function isStepIsolationActive() {
    return isThinkingStepGenerating && settings.is_step_isolation_enabled !== false;
}

// settings - ui

/**
 * @param {HTMLSelectElement} presetSelector
 * @param {string} selectedName
 * @return {void}
 */
function fillPresetOptions(presetSelector, selectedName) {
    presetSelector.innerHTML = '';

    const presetNames = system_prompts.map(preset => preset.name);
    if (selectedName && !presetNames.includes(selectedName)) {
        const missingOption = new Option(`${selectedName} (missing)`, selectedName, false, true);
        missingOption.disabled = true;
        presetSelector.append(missingOption);
    }

    for (const presetName of presetNames) {
        presetSelector.append(new Option(presetName, presetName, false, presetName === selectedName));
    }
}

/**
 * The selected value of a dropdown is kept in sync with the stored preset name, so it is enough to repopulate in place
 *
 * @return {void}
 */
export function refreshPromptOverridePresets() {
    document.querySelectorAll('.stepthink_override_preset').forEach(
        presetSelector => fillPresetOptions(presetSelector, presetSelector.value),
    );
}

/**
 * @return {void}
 */
export function updatePromptOverrideNotices() {
    $('.stepthink_override_notice').toggle(getContext().mainApi === 'openai');
}

/**
 * Materializes the override descriptor of the given level on the first edit, so that untouched steps and characters
 * keep inheriting without anything being written to the settings file
 *
 * @param {function(string, ?object): (function(): void)} handlerFactory
 * @param {object} owner
 * @param {OverrideChain} chain
 * @param {string} fieldName
 * @return {(function(): void)}
 */
function onOverrideInput(handlerFactory, owner, chain, fieldName) {
    return function (...args) {
        owner[chain.setting_name] ??= defaultOverride();

        return handlerFactory(fieldName, owner[chain.setting_name]).apply(this, args);
    };
}

/**
 * @param {OverrideChain} chain
 * @param {object} owner
 * @param {string} suffix
 * @return {HTMLDivElement}
 */
function renderOverrideBlock(chain, owner, suffix) {
    const override = owner[chain.setting_name];

    const container = document.createElement('div');
    container.classList.add('flex-container', 'flexFlowColumn', 'marginTopBot5');

    const headerContainer = document.createElement('div');
    headerContainer.classList.add('flex-container', 'alignItemsCenter', 'justifySpaceBetween', 'flexFlowRow');

    const label = document.createElement('label');
    label.classList.add('checkbox_label', 'expander');
    label.setAttribute('for', `stepthink_${chain.setting_name}_enabled${suffix}`);
    label.setAttribute('title', chain.hint);

    const isEnabled = document.createElement('input');
    isEnabled.setAttribute('id', `stepthink_${chain.setting_name}_enabled${suffix}`);
    isEnabled.setAttribute('type', 'checkbox');
    isEnabled.checked = override?.enabled === true;

    label.append(isEnabled, document.createTextNode(chain.label));

    const source = document.createElement('select');
    source.setAttribute('id', `stepthink_${chain.setting_name}_source${suffix}`);
    source.setAttribute('title', 'Where the overriding prompt is taken from');
    source.classList.add('text_pole', 'widthNatural');
    source.append(
        new Option('Custom text', 'text', false, override?.source !== 'preset'),
        new Option('Preset', 'preset', false, override?.source === 'preset'),
    );

    headerContainer.append(label, source);

    const preset = document.createElement('select');
    preset.setAttribute('id', `stepthink_${chain.setting_name}_preset${suffix}`);
    preset.setAttribute('title', 'The prompt is read from this system prompt preset every time a thinking step is generated');
    preset.classList.add('text_pole', 'stepthink_override_preset');
    fillPresetOptions(preset, override?.preset_name ?? '');

    const text = document.createElement('textarea');
    text.setAttribute('id', `stepthink_${chain.setting_name}_text${suffix}`);
    text.setAttribute('rows', '4');
    text.classList.add('text_pole', 'textarea_compact');
    text.value = override?.text ?? '';

    const toggleOverrideControls = () => {
        const isPresetSource = source.value === 'preset';

        source.style.display = isEnabled.checked ? '' : 'none';
        preset.style.display = isEnabled.checked && isPresetSource ? '' : 'none';
        text.style.display = isEnabled.checked && !isPresetSource ? '' : 'none';
    };

    isEnabled.addEventListener('input', onOverrideInput(onCheckboxInput, owner, chain, 'enabled'));
    source.addEventListener('input', onOverrideInput(onTextareaInput, owner, chain, 'source'));
    preset.addEventListener('input', onOverrideInput(onTextareaInput, owner, chain, 'preset_name'));
    text.addEventListener('input', onOverrideInput(onTextareaInput, owner, chain, 'text'));

    isEnabled.addEventListener('input', toggleOverrideControls);
    source.addEventListener('input', toggleOverrideControls);
    preset.addEventListener('focus', () => fillPresetOptions(preset, preset.value));

    container.append(headerContainer, preset, text);
    toggleOverrideControls();

    return container;
}

/**
 * @param {string} suffix
 * @return {HTMLElement}
 */
function renderChatCompletionNotice(suffix) {
    const notice = document.createElement('small');
    notice.setAttribute('id', `stepthink_override_notice${suffix}`);
    notice.classList.add('stepthink_override_notice');
    notice.innerText = 'Prompt overrides are not supported on Chat Completion APIs and are ignored while one is selected.';

    return notice;
}

/**
 * Renders both override chains of a single settings level. The descriptors are read defensively, because an untouched
 * character or step has none until it is edited
 *
 * @param {HTMLElement} container
 * @param {object} owner - the object holding, or about to hold, the override descriptors of this level
 * @param {string} suffix - discriminates the element ids of this level from the other rendered levels
 * @return {void}
 */
export function renderPromptOverrides(container, owner, suffix = '') {
    for (const chain of overrideChains) {
        container.append(renderOverrideBlock(chain, owner, suffix));
    }
    container.append(renderChatCompletionNotice(suffix));

    updatePromptOverrideNotices();
}
