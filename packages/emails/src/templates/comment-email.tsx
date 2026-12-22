import { Button } from "@react-email/button";
import { Text } from "@react-email/text";
import { buttonStyle, Layout, textStyle } from "./layout.tsx";

/** A notification about a project: who did what, their comment if any, and a link. */
export function CommentEmail(props: {
  preview: string;
  heading: string;
  intro: string;
  quote: string | null;
  url: string;
  action?: string;
  footer?: string;
}) {
  return (
    <Layout
      preview={props.preview}
      heading={props.heading}
      footer={
        props.footer ??
        "You get these emails when someone mentions you or replies in a comment thread you're part of."
      }
    >
      <Text style={textStyle}>{props.intro}</Text>
      {props.quote === null ? null : (
        <Text
          style={{
            ...textStyle,
            borderLeft: "3px solid #e4e4e7",
            margin: "0 0 20px",
            paddingLeft: "12px",
            whiteSpace: "pre-wrap",
          }}
        >
          {props.quote}
        </Text>
      )}
      <Button href={props.url} style={buttonStyle}>
        {props.action ?? "Open the comment"}
      </Button>
    </Layout>
  );
}
