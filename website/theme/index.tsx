import { NoSSR, useLang, usePage } from '@rspress/core/runtime';
import {
  Layout as BaseLayout,
  DocLayout as BasicDocLayout,
  type DocLayoutProps,
  Link,
} from '@rspress/core/theme-original';
import {
  Search as PluginAlgoliaSearch,
  ZH_LOCALES,
} from '@rspress/plugin-algolia/runtime';
import { Announcement } from '@rstackjs/doc-ui/announcement';
import { BlogBackButton } from '@rstackjs/doc-ui/blog-back-button';
import { NavIcon } from '@rstackjs/doc-ui/nav-icon';

import { useI18nUrl } from './components/utils';
import { HomeLayout } from './pages';
import '@rstackjs/doc-ui/theme.css';
import './tailwind.css';
import './index.scss';

const Search = () => {
  const lang = useLang();
  return (
    <PluginAlgoliaSearch
      docSearchProps={{
        appId: 'TRUZL3HFAU', // cspell:disable-line
        apiKey: '3cf720e0589287b96f68a8c7bad7f682', // cspell:disable-line
        indexName: 'rstest',
        searchParameters: {
          facetFilters: [`lang:${lang}`],
        },
      }}
      locales={ZH_LOCALES}
    />
  );
};

const DocLayout = (props: DocLayoutProps) => {
  const { page } = usePage();
  const lang = useLang();

  return (
    <BasicDocLayout
      {...props}
      beforeDocContent={
        <>
          <BlogBackButton
            pathname={page.routePath}
            lang={lang}
            LinkComp={Link}
          />
          {props.beforeDocContent}
        </>
      }
    />
  );
};

const Layout = () => {
  const { page } = usePage();
  const lang = useLang();
  const tUrl = useI18nUrl();

  return (
    <BaseLayout
      beforeNavTitle={<NavIcon />}
      beforeNav={
        page.pageType === 'home' && (
          <NoSSR>
            <Announcement
              barClassName="rstest-announcement"
              href={tUrl('/blog/announcing-1-0')}
              message={
                lang === 'zh'
                  ? 'Rstest 1.0 正式发布！→'
                  : 'Rstest 1.0 is here! →'
              }
              localStorageKey="rstest-v1-announcement-closed"
            />
          </NoSSR>
        )
      }
    />
  );
};

export * from '@rspress/core/theme-original';
export { DocLayout, HomeLayout, Layout, Search };
