import { Button } from "@react-email/button";
import { Link } from "@react-email/link";
import { Text } from "@react-email/text";
import { buttonStyle, Layout, textStyle } from "./layout.tsx";

/** One call to action: verify email, magic link, password reset, "you already have an account". */
export function ActionEmail(props: {
  preview: string;
  heading: string;
  intro: string;
  action: string;
  url: string;
  /** Omitted for links that don't expire (a plain link to the sign-in page). */
  expiry?: string;
  footer?: string;
}) {
  return (
    <Layout preview={props.preview} heading={props.heading} footer={props.footer}>
      <Text style={textStyle}>{props.intro}</Text>
      <Button href={props.url} style={buttonStyle}>
        {props.action}
      </Button>
      {props.expiry ? <Text style={textStyle}>This link expires in {props.expiry}.</Text> : null}
      <Text style={{ ...textStyle, fontSize: "13px", wordBreak: "break-all" }}>
        Or paste this address into your browser: <Link href={props.url}>{props.url}</Link>
      </Text>
    </Layout>
  );
}
