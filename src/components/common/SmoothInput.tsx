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
  delayMs?: number;
  flushOnEnter?: boolean;
}

/**
 * Ô nhập tìm kiếm tách trạng thái gõ cục bộ khỏi component cha nặng (bảng nhiều dòng, form lớn).
 * Ký tự gõ hiển thị tức thì 60fps; sự kiện lọc ở component cha được gộp debounce trong startTransition.
 */
export const SmoothInput = forwardRef<HTMLInputElement, SmoothInputProps>(
  (
    {
      value,
      onValueChange,
      delayMs = 95,
      flushOnEnter = false,
      onKeyDown,
      type = 'text',
      ...rest
    },
    ref
  ) => {
    const [localValue, setLocalValue] = useState(value);
    const lastEmittedRef = useRef(value);
    const timerRef = useRef<number | null>(null);
    const onValueChangeRef = useRef(onValueChange);
    onValueChangeRef.current = onValueChange;

    const clearPendingTimer = useCallback(() => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    useEffect(() => {
      if (value !== lastEmittedRef.current) {
        clearPendingTimer();
        lastEmittedRef.current = value;
        setLocalValue(value);
      }
    }, [value, clearPendingTimer]);

    useEffect(() => clearPendingTimer, [clearPendingTimer]);

    const commitValue = useCallback((nextVal: string) => {
      clearPendingTimer();
      if (nextVal === lastEmittedRef.current) return;
      lastEmittedRef.current = nextVal;
      startTransition(() => {
        onValueChangeRef.current(nextVal);
      });
    }, [clearPendingTimer]);

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.value;
      setLocalValue(next);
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
      if (flushOnEnter && e.key === 'Enter' && localValue !== lastEmittedRef.current) {
        commitValue(localValue);
      }
      onKeyDown?.(e);
    };

    return (
      <input
        ref={ref}
        type={type}
        value={localValue}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        {...rest}
      />
    );
  }
);

SmoothInput.displayName = 'SmoothInput';
