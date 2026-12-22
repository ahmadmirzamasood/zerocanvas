"use client";

import { Button } from "@zerocanvas/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@zerocanvas/ui/components/dialog";
import { Input } from "@zerocanvas/ui/components/input";
import { Label } from "@zerocanvas/ui/components/label";
import { type FormEvent, useState } from "react";
import { ApiRequestError, accountApi } from "@/lib/api-client";

/** Settings → Account (P10-5): download your data, or delete the account. */
export function AccountPanel({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().toLowerCase() === email.toLowerCase();

  async function onDelete(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      await accountApi.remove(typed);
      // The session is gone with the account; a full load leaves no cached app state behind.
      window.location.assign("/sign-in?deleted=1");
    } catch (err) {
      setError(
        err instanceof ApiRequestError ? err.message : "Couldn't delete the account. Try again.",
      );
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="account-heading" className="grid gap-8">
      <div className="grid gap-1">
        <h1 id="account-heading" className="text-2xl font-semibold tracking-tight">
          Account
        </h1>
        <p className="text-sm text-muted-foreground">Signed in as {email}.</p>
      </div>

      <div className="grid gap-3 rounded-xl border p-5">
        <div className="grid gap-1">
          <h2 className="font-medium">Download your data</h2>
          <p className="text-sm text-muted-foreground">
            One JSON file with your profile, workspaces, projects and their designs, version
            history, comments, skills, usage and activity log. Images are listed by name; download
            them from each project&rsquo;s Assets panel. To get a project&rsquo;s code, use Export
            code in the editor.
          </p>
        </div>
        <div>
          <Button asChild variant="outline">
            <a href="/api/account/export" download data-testid="download-data">
              Download your data
            </a>
          </Button>
        </div>
      </div>

      <div className="grid gap-3 rounded-xl border border-destructive/40 p-5">
        <div className="grid gap-1">
          <h2 className="font-medium">Delete account</h2>
          <p className="text-sm text-muted-foreground">
            Deletes your account, your workspace and every project in it, with their history,
            images, comments and temporary links, at once. It can&rsquo;t be undone, so download
            your data first if you want to keep it. Sites you published to GitHub or Vercel stay
            there; they are yours.
          </p>
        </div>
        <div>
          <Button variant="destructive" onClick={() => setOpen(true)}>
            Delete account…
          </Button>
        </div>
      </div>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setTyped("");
            setError(null);
          }
        }}
      >
        <DialogContent>
          <form onSubmit={onDelete} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Delete your account?</DialogTitle>
              <DialogDescription>
                Everything in your workspace is deleted and can&rsquo;t be restored. If you pay for
                Pro, cancel it in Billing first.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor="confirm-email">
                Type <span className="font-medium">{email}</span> to confirm
              </Label>
              <Input
                id="confirm-email"
                name="confirm"
                autoComplete="off"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoFocus
              />
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" variant="destructive" disabled={!matches || pending}>
                {pending ? "Deleting…" : "Delete account"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
