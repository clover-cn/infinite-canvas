import { notFound } from 'next/navigation';
import { agreementVersion, legalDocuments, legalNotice, type LegalId } from '@infinite-canvas/shared/legal';

const ids = Object.keys(legalDocuments) as LegalId[];
type Props = { params: Promise<{ id: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return ids.map((id) => ({ id }));
}

async function documentId({ params }: Props) {
  const { id } = await params;
  const key = ids.find((item) => item === id);
  if (!key) notFound();
  return key;
}

export async function generateMetadata(props: Props) {
  const id = await documentId(props);
  return { title: '星序画布' + legalDocuments[id].title };
}

export default async function LegalPage(props: Props) {
  const id = await documentId(props);
  const doc = legalDocuments[id];
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-12 leading-8 wrap-anywhere sm:px-10">
      <header className="border-b pb-6">
        <p className="text-sm text-fd-muted-foreground">星序画布 · 版本 {agreementVersion}</p>
        <h1 className="my-3 text-3xl font-semibold">{doc.title}</h1>
        <p className="text-sm leading-6">{legalNotice}</p>
      </header>
      <article>
        {doc.sections.map(([heading, body]) => (
          <section key={heading} className="my-8">
            <h2 className="mb-2 text-lg font-semibold">{heading}</h2>
            <p>{body}</p>
          </section>
        ))}
      </article>
      <nav aria-label="其他协议和说明" className="flex flex-wrap gap-x-5 gap-y-2 border-t pt-6 text-sm">
        {ids.filter((key) => key !== id).map((key) => (
          <a key={key} href={'/legal/' + key} className="underline underline-offset-4">{legalDocuments[key].title}</a>
        ))}
      </nav>
    </main>
  );
}
