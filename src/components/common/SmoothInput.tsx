import React, {
  forwardRef,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState
} from 'react';

export interface SmoothInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onValueChange: (value: string) => void;
  onLiveChange?: (value: string) => void;
  delayMs?: number;
  flushOnEnter?: boolean;
  flushOnBlur?: boolean;
}

/**
 * Ô nhập tách trạng thái gõ cục bộ khỏi component cha nặng (bảng nhiều dòng, form lớn).
 * Ký tự gõ hiển thị tức thì 60fps; sự kiện cập nhật ở component cha được gộp debounce trong startTransition.
 */
export const SmoothInput = forwardRef<HTMLInputElement, SmoothInputProps>(
  (
    {
      value,
      onValueChange,
      onLiveChange,
      delayMs = 95,
      flushOnEnter = false,
      flushOnBlur = false,
      onKeyDown,
      onBlur,
      type = 'text',
      ...rest
    },
    ref
  ) => {
    const [localValue, setLocalValue] = useState(value);
    const localValueRef = useRef(value);
    localValueRef.current = localValue;
    const lastEmittedRef = useRef(value);
    const timerRef = useRef<number | null>(null);
    const isFocusedRef = useRef(false);
    const onValueChangeRef = useRef(onValueChange);
    onValueChangeRef.current = onValueChange;
    const onLiveChangeRef = useRef(onLiveChange);
    onLiveChangeRef.current = onLiveChange;

    const clearPendingTimer = useCallback(() => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    useEffect(() => {
      if (value !== lastEmittedRef.current) {
        if (type === 'number' && isFocusedRef.current && value !== '' && localValueRef.current !== '') {
          const propNum = Number(value);
          const localNum = Number(localValueRef.current);
          if (Number.isFinite(propNum) && Number.isFinite(localNum) && propNum === localNum) {
            lastEmittedRef.current = value;
            return;
          }
        }
        clearPendingTimer();
        lastEmittedRef.current = value;
        localValueRef.current = value;
        setLocalValue(value);
      }
    }, [value, type, clearPendingTimer]);

    useEffect(() => clearPendingTimer, [clearPendingTimer]);

    const commitValue = useCallback(
      (nextVal: string, sync = false) => {
        clearPendingTimer();
        if (nextVal === lastEmittedRef.current) return;
        lastEmittedRef.current = nextVal;
        if (sync) {
          onValueChangeRef.current(nextVal);
        } else {
          startTransition(() => {
            onValueChangeRef.current(nextVal);
          });
        }
      },
      [clearPendingTimer]
    );

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.value;
      localValueRef.current = next;
      setLocalValue(next);
      onLiveChangeRef.current?.(next);
      clearPendingTimer();

      if (next === '') {
        commitValue('');
        return;
      }

      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (next === lastEmittedRef.current) return;
        lastEmittedRef.current = next;
        startTransition(() => {
          onValueChangeRef.current(next);
        });
      }, delayMs);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (flushOnEnter && e.key === 'Enter' && localValueRef.current !== lastEmittedRef.current) {
        commitValue(localValueRef.current, true);
      }
      onKeyDown?.(e);
    };

    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      isFocusedRef.current = true;
      rest.onFocus?.(e);
    };

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      isFocusedRef.current = false;
      if (flushOnBlur && localValueRef.current !== lastEmittedRef.current) {
        commitValue(localValueRef.current, true);
      } else if (type === 'number' && localValueRef.current !== value) {
        lastEmittedRef.current = value;
        localValueRef.current = value;
        setLocalValue(value);
      }
      onBlur?.(e);
    };

    return (
      <input
        {...rest}
        ref={ref}
        type={type}
        value={localValue}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
      />
    );
  }
);

SmoothInput.displayName = 'SmoothInput';
