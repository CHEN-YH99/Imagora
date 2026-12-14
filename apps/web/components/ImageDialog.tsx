"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

export function ImageDialog({
  label,
  onClose,
  children,
  sheet = false
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  sheet?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={`image-dialog fixed inset-0 border-0 p-0 text-white ${
        sheet
          ? "mx-auto mb-0 mt-auto max-h-[85dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-3xl bg-[#171c19] backdrop:bg-black/65"
          : "m-0 h-dvh max-h-none w-full max-w-none overflow-hidden bg-[#080a09]"
      }`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (sheet && event.target === ref.current) onClose();
      }}
    >
      {children}
    </dialog>
  );
}
