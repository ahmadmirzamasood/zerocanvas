import { Button } from "@zerocanvas/ui/components/button";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 px-6">
      <p className="text-sm font-medium text-muted-foreground">ZeroCanvas</p>
      <h1 className="text-4xl font-semibold tracking-tight">
        Design websites visually. Get real code.
      </h1>
      <p className="text-lg text-muted-foreground">
        A visual builder that compiles your design into a Next.js or Astro project you own.
      </p>
      <div>
        <Button asChild>
          <a href="/status">Check platform status</a>
        </Button>
      </div>
      <nav aria-label="Legal" className="flex gap-4 text-sm text-muted-foreground">
        <a className="hover:underline" href="/terms">
          Terms
        </a>
        <a className="hover:underline" href="/privacy">
          Privacy
        </a>
        <a className="hover:underline" href="/security">
          Security
        </a>
      </nav>
    </main>
  );
}
