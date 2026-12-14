import { assertEquals, assertRejects } from "@std/assert";
import { streamCsv } from "../_shared/csv.ts";

Deno.test("CSV export emits one header, sanitizes each page and audits completed rows", async () => {
  const audits: unknown[] = [];
  const rows = [{ name: "First" }, { name: "=formula" }, { name: "A,B" }];
  const stream = await streamCsv(
    ["name"],
    2,
    (offset) => Promise.resolve(rows.slice(offset, offset + 2)),
    (count, completed) => {
      audits.push({ count, completed });
      return Promise.resolve();
    },
  );
  assertEquals(await new Response(stream).text(), 'name\nFirst\n\'=formula\n"A,B"\n');
  assertEquals(audits, [{ count: 3, completed: true }]);
});

Deno.test("CSV export aborts a partial stream and audits once on page failure", async () => {
  const audits: unknown[] = [];
  const stream = await streamCsv(
    ["name"],
    1,
    (offset) => offset ? Promise.reject(new Error("query failed")) : Promise.resolve([{ name: "One" }]),
    (count, completed) => {
      audits.push({ count, completed });
      return Promise.resolve();
    },
  );
  await assertRejects(() => new Response(stream).text(), Error, "query failed");
  assertEquals(audits, [{ count: 1, completed: false }]);
});

Deno.test("CSV export reports cancellation once without continuing the download", async () => {
  const audits: unknown[] = [];
  const stream = await streamCsv(["name"], 1, () => Promise.resolve([{ name: "One" }]), (count, completed) => {
    audits.push({ count, completed });
    return Promise.resolve();
  });
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel();
  assertEquals(audits, [{ count: 1, completed: false }]);
});
