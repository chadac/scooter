// Settings → GitHub: link the user's GitHub account, one per connection (the root and
// each profile with userAuth), so Scooter acts as them in their private conversations.
import { useEffect, useState } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { Spinner } from "@/components/ui/spinner";
import { LinkedAccountTab, contribFetch } from "@/src/contrib/sdk";

interface Connection {
  name: string;
  label: string;
}

const description = (
  <p>
    In your private conversations, Scooter pushes, opens pull requests and comments on GitHub as you, and your
    commits name you as author with Scooter as co-author. Shared conversations still act as the Scooter app.
    Linking through GitHub reaches repositories where the Scooter app is installed. A fine-grained personal
    access token reaches others.
  </p>
);
const patHint = "A fine-grained token with Contents, Pull requests and Issues (read and write) on the repositories you want.";

export default function GitHubSettingsTab() {
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    contribFetch("github", "connections")
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
        setConnections((await res.json()) as Connection[]);
      })
      .catch((e) => setError(String(e)));
  }, []);

  if (error) return <ErrorState title="Couldn't load your GitHub accounts" error={error} />;
  if (!connections) return <Spinner />;
  return (
    <div className="space-y-8">
      {connections.map((c, i) => (
        <LinkedAccountTab
          key={c.name}
          contrib="github"
          connection={c.name || undefined}
          label={c.label}
          description={i === 0 ? description : null}
          patHint={patHint}
        />
      ))}
    </div>
  );
}
