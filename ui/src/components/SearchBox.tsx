import { IconSearch } from "./icons.js";

/** The search of a list. `/` puts the cursor in it. */
export function SearchBox({ label, value, onChange }: { label: string; value: string; onChange(value: string): void }) {
  return (
    <label className="search">
      <IconSearch />
      <span className="sr-only">{label}</span>
      <input
        type="search"
        placeholder={label}
        maxLength={200}
        value={value}
        data-search
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
