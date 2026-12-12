import { redirect } from "next/navigation";

export default async function GeneratePage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.set(key, value);
    else if (value) value.forEach((item) => params.append(key, item));
  }
  redirect(`/chat${params.size ? "?" + params.toString() : ""}`);
}
