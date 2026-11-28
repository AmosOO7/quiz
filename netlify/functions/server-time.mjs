export default async () =>
  new Response(JSON.stringify({ serverTime: Date.now() }), {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    },
  });
