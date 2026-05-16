import { Card } from "./Card.js";

export interface LayoutProps {
  heading: string;
}

export const Layout = (props: LayoutProps) => {
  return (
    <main>
      <h1>{props.heading}</h1>
      <Card title="welcome" />
    </main>
  );
};
