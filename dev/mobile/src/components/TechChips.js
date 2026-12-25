// The tech chips input of "Meu perfil" (spec dev/docs/14-mobile-profile-spec.md US-6, AC-T1 to
// AC-T9, AC-32 to AC-36, AC-38 to AC-40). Presentation and focus only: pages/MyProfile.js holds
// the chips and the field text and applies the rules (services/techChips.js).
//
// Each chip is `{ key, text }`: the key is the chip's identity on screen (stable when a chip before
// it is removed, distinct for stored duplicates); the index is only in the testIDs (spec section 8).
import React, { useEffect, useRef } from 'react';
import { AccessibilityInfo, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { TECH_MESSAGES, countText, removeLabel } from '../services/techChips';
import { colors } from '../theme';

// Hidden from screen readers: the visible label and help are the field's own label and hint, so
// they are no extra stops (AC-33 reading order: field, "Adicionar", counter, chips).
const HIDDEN_FROM_SCREEN_READERS = { importantForAccessibility: 'no', accessibilityElementsHidden: true };

const INPUT_FOCUS = 'input';

/**
 * @param {{
 *   chips: { key: string, text: string }[],
 *   text: string,
 *   error: string | null,
 *   disabled: boolean,
 *   onChangeText: (text: string) => void,
 *   onAdd: () => void,
 *   onRemove: (index: number) => void,
 *   fieldRef?: { current: any },
 * }} props - `fieldRef` also gets the tech field's host view (the parent's focus requests)
 */
function TechChips({ chips, text, error, disabled, onChangeText, onAdd, onRemove, fieldRef }) {
  const inputRef = useRef(null);
  const removeRefs = useRef(new Map());
  // Where the screen-reader focus goes once a removal has re-rendered the chips (AC-40).
  const pendingFocus = useRef(null);

  function remove(index) {
    if (disabled) return;
    const next = chips[index + 1] || chips[index - 1];
    pendingFocus.current = next ? next.key : INPUT_FOCUS;
    onRemove(index);
  }

  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    const node = target === INPUT_FOCUS ? inputRef.current : removeRefs.current.get(target);
    // Moves the screen reader's focus only; it never opens the keyboard.
    if (node) AccessibilityInfo.sendAccessibilityEvent(node, 'focus');
  }, [chips]);

  const disabledState = { disabled };

  return (
    <View style={styles.section}>
      <Text style={styles.label} {...HIDDEN_FROM_SCREEN_READERS}>{TECH_MESSAGES.label}</Text>
      <View style={styles.inputRow}>
        <TextInput
          ref={(node) => {
            inputRef.current = node;
            if (fieldRef) fieldRef.current = node;
          }}
          testID="profile-tech-input"
          style={[styles.input, disabled && styles.inputDisabled]}
          accessibilityLabel={TECH_MESSAGES.label}
          accessibilityHint={TECH_MESSAGES.help}
          accessibilityState={disabledState}
          placeholder={TECH_MESSAGES.placeholder}
          placeholderTextColor="#999"
          value={text}
          onChangeText={onChangeText}
          editable={!disabled}
          // The typed case is kept, nothing is corrected (R3).
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          spellCheck={false}
          // The return key adds, and the keyboard and the focus stay (R3).
          returnKeyType="done"
          submitBehavior="submit"
          onSubmitEditing={onAdd}
        />
        <Pressable
          testID="profile-tech-add"
          accessibilityRole="button"
          accessibilityLabel={TECH_MESSAGES.addLabel}
          accessibilityState={disabledState}
          disabled={disabled}
          onPress={onAdd}
          style={({ pressed }) => [styles.addButton, (pressed || disabled) && styles.dimmed]}
        >
          <Text style={styles.addButtonText}>{TECH_MESSAGES.add}</Text>
        </Pressable>
      </View>
      <Text style={styles.help} {...HIDDEN_FROM_SCREEN_READERS}>{TECH_MESSAGES.help}</Text>
      {error ? <Text testID="profile-techs-error" style={styles.error}>{error}</Text> : null}
      <Text testID="profile-tech-count" style={styles.count}>{countText(chips.length)}</Text>
      <View testID="profile-tech-list" style={styles.chips}>
        {chips.map((chip, index) => (
          <View key={chip.key} style={styles.chip}>
            {/* Not a stop of its own: the remove control says the tech (AC-38). Tapping it does
                nothing (AC-T7). */}
            <Text testID={`profile-tech-chip-${index}`} style={styles.chipText} {...HIDDEN_FROM_SCREEN_READERS}>
              {chip.text}
            </Text>
            <Pressable
              ref={(node) => {
                if (node) removeRefs.current.set(chip.key, node);
                else removeRefs.current.delete(chip.key);
              }}
              testID={`profile-tech-remove-${index}`}
              accessibilityRole="button"
              accessibilityLabel={removeLabel(chip.text)}
              accessibilityState={disabledState}
              disabled={disabled}
              onPress={() => remove(index)}
              style={({ pressed }) => [styles.removeButton, (pressed || disabled) && styles.dimmed]}
            >
              <Text style={styles.removeButtonText}>×</Text>
            </Pressable>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginBottom: 24,
  },
  label: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#333',
    marginBottom: 8,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  input: {
    flex: 1,
    minHeight: 48,
    backgroundColor: '#FFF',
    color: '#333',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CCC',
    paddingHorizontal: 15,
    fontSize: 16,
  },
  inputDisabled: {
    backgroundColor: '#EEE',
  },
  addButton: {
    minWidth: 44,
    minHeight: 48,
    marginLeft: 10,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
  },
  dimmed: {
    opacity: 0.6,
  },
  help: {
    marginTop: 6,
    color: '#666',
  },
  error: {
    marginTop: 6,
    color: '#C0392B',
  },
  count: {
    marginTop: 6,
    color: '#333',
  },
  // Chips wrap onto further lines (AC-35); a long tech wraps inside its chip, the remove control
  // keeps its 44 x 44 pt (AC-36), and the margins keep neighbours apart.
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 8,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    marginRight: 8,
    marginBottom: 8,
    paddingLeft: 12,
    borderRadius: 22,
    backgroundColor: colors.primaryTint,
  },
  chipText: {
    flexShrink: 1,
    color: '#333',
    fontSize: 16,
    paddingVertical: 10,
  },
  removeButton: {
    width: 44,
    minHeight: 44,
    flexShrink: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  removeButtonText: {
    fontSize: 20,
    color: colors.secondary,
  },
});

export default TechChips;
