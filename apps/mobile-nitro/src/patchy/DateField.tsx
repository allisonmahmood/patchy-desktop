// The system's compact day and time fields, for a wall-clock day (`YYYY-MM-DD`) and time (`HH:MM`) in
// no time zone, as a schedule's form keeps them.
import { PatchyDateField } from "app-patchyviews";
import { useLayoutEffect, useRef, useState } from "react";
import { registerView, type SharedViewProps, View, viewPropsSetters } from "nitro-ui-renderer";

import { useFormattingLocale } from "../i18n/messages.ts";
import { useTheme } from "../ui/theme.ts";

interface NativeProps extends SharedViewProps {
  mode?: "date" | "time";
  value?: string;
  dark?: boolean;
  locale?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    PatchyDateField: { view: PatchyDateField; props: NativeProps };
  }
}

const NativeField = registerView("PatchyDateField", () => new PatchyDateField(), {
  ...viewPropsSetters,
  mode: (view, value) => {
    view.mode = value ?? "time";
  },
  value: (view, value) => {
    view.value = value ?? "";
  },
  dark: (view, value) => {
    view.dark = value ?? false;
  },
  locale: (view, value) => {
    view.locale = value ?? "";
  },
});

/** A day and a time, or the time alone with no `date`. */
export function DateTimeField(props: {
  readonly date: string | null;
  readonly time: string;
  readonly onChange: (next: { readonly date: string; readonly time: string }) => void;
}) {
  // A time alone still needs a day to be on. Any will do.
  const value = `${props.date ?? "2000-01-01"}T${props.time}`;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {props.date === null ? null : (
        <Field mode="date" value={value} width={150} onChange={props.onChange} />
      )}
      <Field mode="time" value={value} width={110} onChange={props.onChange} />
    </View>
  );
}

function Field(props: {
  readonly mode: "date" | "time";
  readonly value: string;
  readonly width: number;
  readonly onChange: (next: { readonly date: string; readonly time: string }) => void;
}) {
  const theme = useTheme();
  const locale = useFormattingLocale();
  const latest = useRef(props.onChange);
  useLayoutEffect(() => {
    latest.current = props.onChange;
  });
  const [attach] = useState(() => (view: PatchyDateField | null) => {
    if (view === null) return;
    view.setOnChange((value) => {
      const [date = "", time = ""] = value.split("T");
      latest.current({ date, time });
    });
    return () => view.setOnChange(undefined);
  });
  return (
    <NativeField
      ref={attach}
      mode={props.mode}
      value={props.value}
      dark={theme.appearance === "dark"}
      locale={locale}
      layout={{ width: props.width, height: 44 }}
    />
  );
}
