"use client";

/**
 * The warning before Ungroup (P4B-6) when the layer carries styling or settings that go away
 * with it. Nothing changes until the user confirms; Undo still brings everything back.
 */
import { Button } from "@zerocanvas/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@zerocanvas/ui/components/dialog";
import { UNGROUP_LOSS_LABEL, type UngroupLoss } from "./ungroup.ts";

export type UngroupRequest = { id: string; name: string; losses: UngroupLoss[] };

export function UngroupDialog(props: {
  request: UngroupRequest | null;
  onCancel: () => void;
  onConfirm: (request: UngroupRequest) => void;
}) {
  const { request } = props;
  return (
    <Dialog open={request !== null} onOpenChange={(o) => !o && props.onCancel()}>
      <DialogContent className="sm:max-w-sm" data-testid="ungroup-dialog">
        <DialogHeader>
          <DialogTitle>Ungroup {request?.name ? `“${request.name}”` : "this layer"}?</DialogTitle>
          <DialogDescription>
            Its children take its place. These belong to the layer itself and are removed with it:
          </DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {request?.losses.map((l) => (
            <li key={l}>{UNGROUP_LOSS_LABEL[l]}</li>
          ))}
        </ul>
        <p className="text-muted-foreground text-sm">Undo brings them back.</p>
        <DialogFooter>
          <Button variant="outline" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button onClick={() => request && props.onConfirm(request)}>Ungroup</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
