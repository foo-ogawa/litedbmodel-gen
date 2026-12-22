--
-- PostgreSQL database dump
--
\restrict abc123
SET statement_timeout = 0;
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;
COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';
CREATE TYPE public.mood AS ENUM ('ok', 'it''s');
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
--
-- Name: users; Type: TABLE; Schema: public; Owner: app
--
CREATE TABLE public.users (
    id integer NOT NULL,
    "Display Name" character varying(100),
    "select" text DEFAULT 'a;b'::text NOT NULL,
    mail public.citext,
    tags text[],
    score numeric(10,2),
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE public.users OWNER TO app;
CREATE SEQUENCE public.users_id_seq AS integer START WITH 1;
ALTER SEQUENCE public.users_id_seq OWNED BY public.users.id;
CREATE TABLE public."Order Items" (
    order_id bigint NOT NULL,
    line_no smallint NOT NULL,
    note text
);
COMMENT ON COLUMN public."Order Items".note IS 'user''s note; optional';
ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);
ALTER TABLE ONLY public."Order Items"
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (order_id, line_no);
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
CREATE TRIGGER t BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.touch();
ALTER TABLE ONLY public."Order Items" REPLICA IDENTITY FULL;
\unrestrict abc123
